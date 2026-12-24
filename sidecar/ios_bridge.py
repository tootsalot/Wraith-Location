"""Wraith iOS bridge: private JSONL stdin/stdout, one explicitly selected USB or Wi-Fi DVT session.

No request is acknowledged until the awaited upstream operation completes.
The DVT set selector expects a device reply; clear is an upstream no-reply selector.
"""
import asyncio
from contextlib import AsyncExitStack, aclosing, suppress
from contextvars import ContextVar
from datetime import datetime, timezone
from functools import cache
import importlib.metadata
import ipaddress
import json
import logging
import math
from pathlib import Path
import re
import socket
import ssl
import sys

PROTOCOL_VERSION = 3
PINNED_VERSION = "11.12.4"
REFRESH_INTERVAL = 1.0
LOCATION_ACK_TIMEOUT = 5.0
# A dozing iPhone turns its Wi-Fi off for a while, and closing the session then would return it
# to its real location. Must stay below the app's update timeout, which ends the helper.
WIFI_ACK_TIMEOUT = 30.0
AWAKE_SECONDS = 180  # How long one request to stay awake lasts if this computer disappears.
AWAKE_RENEW_SECONDS = 60
# The pinned library waits forever if the iPhone never answers, so every step of a request has a limit.
# Together they must stay below the app's limits in backend/ios.mjs, which end the helper.
IMAGE_INSTALL_TIMEOUT = 90.0
IMAGE_TIMEOUT = 150.0  # Downloading and installing Apple's developer files, all of it.
TRUST_TIMEOUT = 30.0  # Includes the 20 seconds someone has to tap Trust.
PROBE_TIMEOUT = 10.0
SERVICES_TIMEOUT = 15.0
PROTOCOL_OUT = sys.stdout
# Third-party prints must never corrupt the protocol stream.
sys.stdout = sys.stderr
logging.basicConfig(stream=sys.stderr, level=logging.WARNING)

import ifaddr
from packaging.version import Version
from pymobiledevice3 import usbmux
from pymobiledevice3.exceptions import AlreadyMountedError, NoSuchBuildIdentityError, RemotePairingCompletedError
from pymobiledevice3.lockdown import create_using_usbmux, get_mobdev2_lockdowns
from pymobiledevice3.pair_records import iter_remote_paired_identifiers
from pymobiledevice3.remote import tunnel_service, userspace_tunnel
from pymobiledevice3.remote.remote_service_discovery import RemoteServiceDiscoveryService
from pymobiledevice3.remote.tunnel_service import (CoreDeviceTunnelProxy, RemotePairingLockdownService,
                                                    RemotePairingTunnelService)
from pymobiledevice3.services.cryptexd import CryptexdService, fetch_cryptex_ddi
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.location_simulation import LocationSimulation
from pymobiledevice3.services.mobile_image_mounter import PersonalizedImageMounter, fetch_personalized_ddi
from pymobiledevice3.services.power_assertion import PowerAssertionService


def emit(value):
    PROTOCOL_OUT.write(json.dumps(value, ensure_ascii=True) + "\n")
    PROTOCOL_OUT.flush()


def explain(error):
    name = type(error).__name__
    if "Usbmuxd" in name:
        if sys.platform.startswith("linux"):
            return "Apple USB services are unavailable. Install usbmuxd (on Ubuntu or Debian: sudo apt install usbmuxd), then reconnect the cable."
        return "Apple USB services are unavailable. On Windows, install Apple Devices or iTunes, open it once and reconnect the cable."
    if any(word in name for word in ("Pair", "Passcode", "UserDenied", "Password")):
        return "Unlock the iPhone and accept Trust This Computer, then try again."
    if "DeveloperMode" in name:
        return "Enable Developer Mode in iPhone Settings → Privacy & Security, restart, and confirm it."
    return f"{name}: {str(error) or 'The iPhone did not complete the operation.'}"


async def usb_lockdown(udid, autopair=False):
    if not isinstance(udid, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,80}", udid):
        raise ValueError("A specific iPhone identifier is required.")
    # Explicit connection_type is essential: a paired phone may also appear over Wi-Fi.
    return await create_using_usbmux(serial=udid, connection_type="USB", autopair=autopair, pair_timeout=20)


# A request chooses its transport explicitly. Child tunnel tasks inherit this
# context, while concurrent discovery and refresh tasks keep their own context.
CONNECTION = ContextVar("wraith_connection", default="usb")


# iOS refuses classic Wi-Fi lockdown on a VPN interface but serves RemotePairing there.
# One iPhone can have a saved Tailscale address, tried before the local network. The
# pinned library proves this computer to the phone but not the phone to this computer,
# so only a network that authenticates both ends itself may carry this route: Tailscale, or
# NordVPN Meshnet, which uses the same address range. The names below say Tailscale for both.
TAILSCALE = ContextVar("wraith_tailscale", default=None)
TAILSCALE_SERVICE = ContextVar("wraith_tailscale_service", default=None)
TAILSCALE_NETWORKS = (ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network("fd7a:115c:a1e0::/48"))
PAIRING_PORT = 49152  # First dynamic port; the usual one, but iOS may choose another.
LAST_PORT = 65535
ROUTE_TIMEOUT = 6.0  # Must stay well inside the app's request timeouts, which end the helper.
PAIR_TIMEOUT = 20.0
TUNNEL_TIMEOUT = 20.0
TAILSCALE_SEEN_SECONDS = 15.0  # An idle scan every two seconds must not repeat the whole pairing handshake.
SEARCH_WORKERS = 200  # Below macOS's default limit of 256 open files.
SEARCH_CONNECT_TIMEOUT = 1.0
SEARCH_COOLDOWN = 300.0


def on_tailscale(address):
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return any(ip in network for network in TAILSCALE_NETWORKS)


def tailscale_target(params):
    value = params.get("tailscale")
    if value is None:
        return None
    if not isinstance(value, dict) or not isinstance(value.get("host"), str) or not on_tailscale(value["host"]):
        raise ValueError("Enter the iPhone's Tailscale or Meshnet address, for example 100.64.0.2.")
    if not isinstance(value.get("udid"), str) or not re.fullmatch(r"[A-Za-z0-9-]{8,80}", value["udid"]):
        raise ValueError("A specific iPhone identifier is required.")
    return {"host": value["host"], "udid": value["udid"], "name": str(value.get("name") or "iPhone")[:120],
            "osVersion": str(value.get("osVersion") or "")[:40]}


def link_type(name):
    return Path("/sys/class/net", name, "type").read_text().strip()


def on_private_tunnel(address):
    """Whether a VPN tunnel holds this address. Some ordinary networks hand out addresses in the
    same range, and nothing there proves which device answers. Windows names the app's adapter.
    macOS and Linux only show that it is a tunnel, so another VPN in this range passes there."""
    address = ipaddress.ip_address(address)
    for adapter in ifaddr.get_adapters():
        if not any(ipaddress.ip_address(ip.ip if ip.is_IPv4 else ip.ip[0]) == address for ip in adapter.ips):
            continue
        if sys.platform == "win32":
            return any(app in adapter.nice_name.lower() for app in ("tailscale", "nordlynx"))
        if sys.platform == "darwin":
            return adapter.name.startswith("utun")
        return link_type(adapter.name) == "65534"  # ARPHRD_NONE: tun and WireGuard, never Ethernet or Wi-Fi.
    return False


def tailscale_running(host):
    """Whether this computer would reach the address through Tailscale or Meshnet. Sends nothing."""
    try:
        with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect((host, PAIRING_PORT))
            source = probe.getsockname()[0]
        return on_tailscale(source) and on_private_tunnel(source)
    except OSError:
        return False


class PairingSession(tunnel_service.SRPClientSession):
    """Pinned 11.12.4 passes the phone's proof as hex bytes, which srptools 2 reads as raw
    bytes, so a correct proof never matches. Pass hex text to the library's own comparison."""
    def verify_proof(self, key_proof, **kwargs):
        if not super().verify_proof(key_proof.decode("ascii") if isinstance(key_proof, bytes) else key_proof, **kwargs):
            raise ConnectionError("The iPhone did not prove the pairing secret.")
        return True


def bounded_connection(address):
    # Upstream opens the tunnel socket synchronously with no timeout, which would
    # freeze the helper if the phone went silent at that moment.
    connection = socket.create_connection(address, timeout=5)
    outlast_silence(connection)
    return connection


def outlast_silence(connection):
    """Windows drops a connection after a few unanswered retries, sooner than WIFI_ACK_TIMEOUT may allow."""
    if sys.platform == "win32":
        connection.setsockopt(socket.IPPROTO_TCP, 5, round(WIFI_ACK_TIMEOUT) + 10)  # TCP_MAXRT, in seconds.


tunnel_service.SRPClientSession = PairingSession
tunnel_service.create_connection = bounded_connection


@cache
def encrypted_tunnel_works():
    """Handshake with ourselves using the pre-shared-key TLS that only the Tailscale tunnel needs.
    Whether a packaged helper can do this depends on the Python it was built with, not on the phone."""
    def context(protocol):
        made = (ssl.SSLContext if sys.version_info >= (3, 13) else tunnel_service.SSLPSKContext)(protocol)
        if protocol == ssl.PROTOCOL_TLS_CLIENT:
            made.check_hostname = False
            made.verify_mode = ssl.CERT_NONE
        made.minimum_version = made.maximum_version = ssl.TLSVersion.TLSv1_2
        made.set_ciphers("PSK")
        return made
    try:
        client, server = context(ssl.PROTOCOL_TLS_CLIENT), context(ssl.PROTOCOL_TLS_SERVER)
        client.set_psk_client_callback(lambda _hint: (None, b"\x01" * 32))
        server.set_psk_server_callback(lambda _identity: b"\x01" * 32)
        up, down = ssl.MemoryBIO(), ssl.MemoryBIO()
        waiting = [client.wrap_bio(down, up), server.wrap_bio(up, down, server_side=True)]
        for _ in range(8):
            for end in list(waiting):
                with suppress(ssl.SSLWantReadError):
                    end.do_handshake()
                    waiting.remove(end)
        return not waiting
    except Exception as error:
        logging.warning("Tailscale tunnel encryption is unavailable: %s", error)
        return False


async def reach(host, port, timeout):
    async with asyncio.timeout(timeout):
        _reader, writer = await asyncio.open_connection(host, port)
        writer.close()
        # The search opens thousands of these; the socket is only free once this returns.
        with suppress(OSError):
            await writer.wait_closed()


class TailscaleRoute:
    """Finds and opens the RemotePairing service of one paired iPhone at its Tailscale address."""
    def __init__(self):
        self.ports = {}
        self.search = None
        self.next_search = {}
        self.searched_silent = set()

    async def attempt(self, target, port):
        service = RemotePairingTunnelService(target["udid"], target["host"], port)
        try:
            await service.connect(autopair=False)
        except BaseException:
            with suppress(Exception):
                await service.close()
            raise
        self.ports[target["host"]] = port
        self.allow_search(target["host"])
        return service

    async def open(self, target):
        host = target["host"]
        if not tailscale_running(host):
            raise ConnectionError("Neither Tailscale nor Nord Meshnet is connected on this computer. Turn on the one you use, then try again.")
        if target["udid"] not in set(iter_remote_paired_identifiers()):
            raise ConnectionError("This iPhone is not set up for Tailscale or Meshnet yet. Connect it by USB and choose Switch to Wi-Fi.")
        try:
            async with asyncio.timeout(ROUTE_TIMEOUT):
                port = self.ports.get(host, PAIRING_PORT)
                await reach(host, port, 4)
                return await self.attempt(target, port)
        except Exception as error:
            # A refused or dropped connection means the phone is there but the port moved.
            silent = isinstance(error, OSError) and not isinstance(error, ConnectionError)
        if self.start_search(target, silent):
            raise ConnectionError(f"Your iPhone did not answer at {host} yet. Wraith is searching for it, which can take two minutes. "
                                  "Keep it unlocked and on Wi-Fi with Tailscale or Meshnet on, then try again.")
        raise ConnectionError(f"Your iPhone did not answer at {host}. Unlock it and check that it is on Wi-Fi, not cellular, with Tailscale or Meshnet on. "
                              "If it still does not answer, connect it by USB and choose Switch to Wi-Fi again.")

    def start_search(self, target, silent):
        """Search in the background, so no request waits for it. Returns whether one is running."""
        if self.search and not self.search.done():
            return True
        host = target["host"]
        if silent:
            # Probably off or asleep: search once, not on every scan. Setup over USB allows another.
            if host in self.searched_silent:
                return False
            self.searched_silent.add(host)
        elif asyncio.get_running_loop().time() < self.next_search.get(host, 0):
            return False
        self.search = asyncio.create_task(self.find_port(target))
        return True

    async def find_port(self, target):
        ports = iter(range(PAIRING_PORT, LAST_PORT + 1))
        found = asyncio.Event()

        async def worker():
            for port in ports:
                if found.is_set():
                    return
                try:
                    await reach(target["host"], port, SEARCH_CONNECT_TIMEOUT)
                    async with asyncio.timeout(ROUTE_TIMEOUT):
                        await (await self.attempt(target, port)).close()
                except Exception:
                    continue
                found.set()
                return

        workers = asyncio.gather(*(worker() for _ in range(SEARCH_WORKERS)))
        winner = asyncio.create_task(found.wait())
        try:
            await asyncio.wait((workers, winner), return_when=asyncio.FIRST_COMPLETED)
        finally:
            winner.cancel()
            workers.cancel()
            with suppress(asyncio.CancelledError):
                await workers
        if not found.is_set():
            self.next_search[target["host"]] = asyncio.get_running_loop().time() + SEARCH_COOLDOWN

    def allow_search(self, host):
        self.next_search.pop(host, None)
        self.searched_silent.discard(host)


async def pair_for_tailscale(lockdown):
    """Create or validate the RemotePairing record over trusted USB."""
    service = await RemotePairingLockdownService.create(lockdown)
    try:
        async with asyncio.timeout(PAIR_TIMEOUT):
            await service.connect(autopair=True)
    except RemotePairingCompletedError:
        pass  # Upstream's normal result after saving a new record.
    finally:
        await service.close()


async def connection_lockdown(udid, autopair=False):
    if CONNECTION.get() == "usb":
        return await usb_lockdown(udid, autopair=autopair)
    if not isinstance(udid, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,80}", udid):
        raise ValueError("A specific iPhone identifier is required.")
    async with asyncio.timeout(8):
        async with aclosing(get_mobdev2_lockdowns(only_paired=True, timeout=2)) as devices:
            async for _address, lockdown in devices:
                # Bonjour names and pairing records alone do not establish identity.
                if lockdown.udid == udid and lockdown.paired:
                    return lockdown
                await lockdown.close()
    raise ConnectionError("This trusted iPhone was not found on Wi-Fi. Unlock it, use the same network and enable Wi-Fi over USB first.")


async def strict_usb_provider(serial, autopair, remotepairing_fallback=False):
    """Use only the requested transport; retain the pinned rootless tunnel lifecycle."""
    service = TAILSCALE_SERVICE.get()
    if service is not None:
        return service, None
    lockdown = await connection_lockdown(serial, autopair=False)
    try:
        if not lockdown.paired:
            raise RuntimeError("Unlock the iPhone and trust this computer first.")
        proxy = await CoreDeviceTunnelProxy.create(lockdown)
        if CONNECTION.get() == "wifi":
            outlast_silence(proxy._service.socket)
        return proxy, lockdown
    except BaseException:
        await lockdown.close()
        raise


userspace_tunnel._create_no_root_tunnel_provider = strict_usb_provider


class Bridge:
    def __init__(self, refresh_interval=REFRESH_INTERVAL, acknowledgement_timeout=LOCATION_ACK_TIMEOUT,
                 wifi_acknowledgement_timeout=WIFI_ACK_TIMEOUT):
        self.session = None
        self.lock = asyncio.Lock()
        self.refresh_interval = refresh_interval
        self.acknowledgement_timeout = acknowledgement_timeout
        self.wifi_acknowledgement_timeout = wifi_acknowledgement_timeout
        self.target_sequence = 0
        self.transport_error = None
        self.route = TailscaleRoute()
        self.tailscale_seen = {}

    async def describe(self, lockdown, connection):
        item = {"id": f"ios:{lockdown.udid}", "serial": lockdown.udid,
                "platform": "ios", "name": lockdown.all_values.get("DeviceName") or lockdown.product_type or "iPhone",
                "osVersion": lockdown.product_version, "connection": connection,
                "state": "unauthorized", "detail": "Unlock your iPhone and trust this computer over USB."}
        if not lockdown.paired:
            pass
        elif Version(lockdown.product_version) < Version("17.4"):
            item.update(state="setup-required", detail="This version supports iOS 17.4 or later.")
        elif not await lockdown.get_developer_mode_status():
            item.update(state="setup-required", detail="Enable Developer Mode in Settings → Privacy & Security.")
        else:
            item.update(state="ready", detail=f"{'Wi-Fi' if connection == 'wifi' else 'USB'} connected. Developer Mode enabled.")
        return item

    async def discover_tailscale(self, target):
        item = {"id": f"ios:{target['udid']}", "serial": target["udid"], "platform": "ios", "name": target["name"],
                "osVersion": target["osVersion"], "connection": "wifi", "state": "ready", "detail": "Connected through the saved iPhone address."}
        session = self.session
        if session and session["udid"] == target["udid"] and session.get("tailscale") and self.session_usable(session):
            return item
        now = asyncio.get_running_loop().time()
        if now - self.tailscale_seen.get(target["host"], -math.inf) < TAILSCALE_SEEN_SECONDS:
            return item
        try:
            service = await self.route.open(target)
        except Exception as error:
            item.update(state="offline", detail=str(error) if isinstance(error, ConnectionError) else explain(error))
            return item
        self.tailscale_seen[target["host"]] = now
        with suppress(Exception):
            await asyncio.wait_for(service.close(), 5)
        return item

    async def discover(self):
        target = TAILSCALE.get()
        if CONNECTION.get() != "wifi" or not target:
            return await self.discover_direct()
        # A computer whose local search fails outright can still use Tailscale.
        item, devices = await asyncio.gather(self.discover_tailscale(target), self.discover_direct(), return_exceptions=True)
        if isinstance(item, BaseException):
            raise item
        if isinstance(devices, BaseException):
            logging.warning("Local Wi-Fi search failed: %s", explain(devices))
            devices = []
        same = [device for device in devices if device["serial"] == item["serial"]]
        if item["state"] != "ready" and same:
            return devices
        return [item, *(device for device in devices if device not in same)]

    async def discover_direct(self):
        result = []
        if CONNECTION.get() == "wifi":
            seen = set()
            # Bound Bonjour discovery so an unreachable paired phone cannot hang a scan.
            try:
                async with asyncio.timeout(8):
                    async with aclosing(get_mobdev2_lockdowns(only_paired=True, timeout=2)) as devices:
                        async for _address, lockdown in devices:
                            try:
                                async with lockdown:
                                    if lockdown.udid not in seen and lockdown.paired:
                                        result.append(await self.describe(lockdown, "wifi"))
                                        seen.add(lockdown.udid)
                            except Exception as error:
                                # One iPhone that drops off must not hide the others.
                                logging.warning("An iPhone on Wi-Fi did not answer: %s", explain(error))
            except TimeoutError:
                pass
            return result
        for device in await usbmux.list_devices():
            if device.connection_type != "USB":
                continue
            try:
                async with asyncio.timeout(PROBE_TIMEOUT):
                    async with await usb_lockdown(device.serial) as lockdown:
                        result.append(await self.describe(lockdown, "usb"))
            except Exception as error:
                result.append({"id": f"ios:{device.serial}", "serial": device.serial,
                               "platform": "ios", "name": "iPhone", "osVersion": "",
                               "connection": "usb", "state": "unauthorized", "detail": explain(error)})
        return result

    async def enable_wifi(self, udid):
        if self.session and (self.session["udid"] != udid or self.session.get("connection", "usb") != "usb"):
            raise RuntimeError("Select the iPhone that owns the USB session.")
        async with await usb_lockdown(udid, autopair=True) as lockdown:
            if not lockdown.paired:
                raise RuntimeError("Unlock the iPhone and trust this computer first.")
            # Cache the existing trusted record for authenticated Bonjour discovery.
            await lockdown.save_pair_record()
            await lockdown.set_enable_wifi_connections(True)
            tailscale = {}
            target = TAILSCALE.get()
            if target and target["udid"] == udid:
                # Only a phone with a saved address gets this second, lasting pairing.
                # A failure is reported but must not block ordinary Wi-Fi.
                self.route.allow_search(target["host"])
                try:
                    if not encrypted_tunnel_works():
                        raise RuntimeError("This build of Wraith cannot open the encrypted connection that Tailscale and Meshnet need. Rebuild the iPhone helper with Python 3.13.")
                    await pair_for_tailscale(lockdown)
                    tailscale = {"tailscale": {"paired": True}}
                except Exception as error:
                    tailscale = {"tailscale": {"paired": False, "error": explain(error)}}
        return {**tailscale, "enabled": True, "message": "Wi-Fi enabled. Keep both devices on the same network, then choose Wi-Fi in Wraith."}

    async def prepare(self, udid):
        async with asyncio.timeout(TRUST_TIMEOUT) as limit:
            async with await connection_lockdown(udid, autopair=True) as lockdown:
                if not lockdown.paired:
                    raise RuntimeError("Unlock the iPhone and trust this computer.")
                if Version(lockdown.product_version) < Version("17.4"):
                    raise RuntimeError("This version requires iOS 17.4 or later.")
                if not await lockdown.get_developer_mode_status():
                    raise RuntimeError("Enable Developer Mode in Settings → Privacy & Security, restart, and confirm it.")
                limit.reschedule(None)  # The developer files have their own, longer limit.
                await self.ensure_image(lockdown)
        return {"ready": True, "message": "iPhone developer services are ready."}

    async def ensure_image(self, provider):
        try:
            async with asyncio.timeout(IMAGE_TIMEOUT):
                await self.install_image(provider)
        except TimeoutError:
            raise RuntimeError("Apple's developer files did not finish downloading or installing. Check this computer's internet connection, keep the iPhone unlocked, then try again.") from None

    async def install_image(self, provider):
        async with PersonalizedImageMounter(provider) as mounter:
            if await mounter.is_image_mounted("Personalized"):
                return
            # Keep potentially slow first-run download off the session event loop.
            image, manifest, trustcache = await asyncio.to_thread(fetch_personalized_ddi)
            try:
                with suppress(AlreadyMountedError):
                    await mounter.mount(image, manifest, trustcache)
                return
            except (KeyError, NoSuchBuildIdentityError) as error:
                # That image lists the iPhones it supports. For a newer one, such as the iPhone 18,
                # pinned 11.12.4 runs past the list and raises KeyError: 'ApBoardID'.
                if isinstance(error, KeyError) and error.args != ("ApBoardID",):
                    raise
        await self.install_any_iphone_image(provider)

    async def install_any_iphone_image(self, provider):
        """Install Apple's other developer image, which isn't tied to a list of iPhones."""
        # Before iOS 26.4 this install crashes the iPhone's installer; upstream has only tried it from 27.
        if Version(provider.product_version) < Version("27.0"):
            raise RuntimeError("Apple's developer files don't cover this iPhone on its current iOS. Update the iPhone to iOS 27 or later, then try again.")
        files = await asyncio.to_thread(fetch_cryptex_ddi)
        if isinstance(provider, RemoteServiceDiscoveryService):
            return await self.install_through_tunnel(provider, files)
        if self.session:
            raise RuntimeError("Restore the active iPhone location before preparing another iPhone.")
        # The installer is only reachable through a tunnel, and one process can hold only one.
        tunnel = userspace_tunnel.UserspaceRsdTunnel(serial=provider.udid, autopair=False, remotepairing_fallback=False)
        rsd = await tunnel.aopen()
        try:
            if rsd.udid != provider.udid:
                raise RuntimeError("Connected iPhone does not match the selected device.")
            await self.install_through_tunnel(rsd, files)
        finally:
            try:
                await asyncio.wait_for(tunnel.aclose(), 8)
            except BaseException as error:
                self.transport_error = error
                raise

    async def install_through_tunnel(self, rsd, files):
        try:
            async with asyncio.timeout(IMAGE_INSTALL_TIMEOUT):
                await CryptexdService(rsd).auto_install_ddi(files)
        except TimeoutError:
            raise RuntimeError("The iPhone did not finish installing Apple's developer files. Restart the iPhone, then try again.") from None

    async def tailscale_service(self, udid):
        """An authenticated Tailscale route, or None and the reason when the local network must serve."""
        target = TAILSCALE.get()
        if CONNECTION.get() != "wifi" or not target or target["udid"] != udid:
            return None, None
        try:
            return await self.route.open(target), None
        except ConnectionError as error:
            self.tailscale_seen.pop(target["host"], None)
            return None, error

    async def connect(self, udid):
        if self.transport_error:
            raise RuntimeError("The previous iPhone transport did not close completely. Reset the connection to retry.")
        if self.session:
            if self.session["udid"] == udid and self.session.get("connection", "usb") == CONNECTION.get():
                # A new lockdown connection after replug says nothing about the old
                # DVT stream. Check its lifetime both before and after the USB probe.
                session = self.session
                if self.session_usable(session) and session.get("tailscale"):
                    # No lockdown exists on this route; the next acknowledgement is the liveness check.
                    return session
                if self.session_usable(session):
                    try:
                        async with asyncio.timeout(PROBE_TIMEOUT):
                            async with await connection_lockdown(udid):
                                if self.session_usable(session):
                                    return session
                    except BaseException:
                        await self.fail_session(session, "iPhone connection ended. Location state is unknown.")
                        raise
                await self.fail_session(session, "iPhone developer connection ended. Location state is unknown.")
            else:
                raise RuntimeError("Restore the active iPhone location before switching devices.")
        service, route_error = await self.tailscale_service(udid)
        if service is None:
            try:
                await self.prepare(udid)
            except OSError:
                if route_error:
                    raise route_error
                raise
        stack = AsyncExitStack()
        token = TAILSCALE_SERVICE.set(service)
        try:
            if service is not None:
                stack.push_async_callback(service.close)
            tunnel = userspace_tunnel.UserspaceRsdTunnel(serial=udid, autopair=False, remotepairing_fallback=False)
            try:
                async with asyncio.timeout(TUNNEL_TIMEOUT):
                    rsd = await stack.enter_async_context(tunnel)
            except TimeoutError:
                if service is None:
                    raise
                raise ConnectionError(f"Your iPhone answered at {TAILSCALE.get()['host']}, but its developer services did not. "
                                      "If you use NordVPN, turn off Post-quantum encryption, Stay invisible on LAN and VPN bypass prevention in its app on the iPhone, then try again. Otherwise stay on USB.") from None
            if rsd.udid != udid:
                raise RuntimeError("Connected iPhone does not match the selected device.")
            if service is not None:
                await self.ensure_image(rsd)
            async with asyncio.timeout(SERVICES_TIMEOUT):
                dvt = await stack.enter_async_context(DvtProvider(rsd))
                location = await stack.enter_async_context(LocationSimulation(dvt))
        except BaseException:
            try:
                await asyncio.wait_for(stack.aclose(), 8)
            except BaseException as error:
                self.transport_error = error
                raise
            raise
        finally:
            TAILSCALE_SERVICE.reset(token)
        session = {"udid": udid, "connection": CONNECTION.get(), "tailscale": service is not None, "stack": stack, "dvt": dvt, "tunnel": tunnel,
                   "location": location, "active": False, "valid": True, "target": None}
        self.session = session
        session["watcher"] = asyncio.create_task(self.watch_session(session))
        if session["connection"] == "wifi":
            session["awake"] = asyncio.create_task(self.keep_awake(rsd))
        return session

    def session_usable(self, session):
        # _closed is pinned 11.12.4's immediate close flag; wait_disconnected()
        # only completes after socket/channel cleanup, which can take seconds.
        return (self.session is session and session.get("valid", True) and
                not getattr(getattr(session.get("dvt"), "dtx", None), "_closed", False) and
                (not session.get("tunnel") or session["tunnel"].rsd is not None))

    def session_event(self, session, error):
        event = {"event": "session-ended", "deviceId": f"ios:{session['udid']}", "error": error}
        target = session.get("target")
        if target:
            event.update(sessionId=target["sessionId"], generation=target["generation"])
        return event

    async def fail_session(self, session, error):
        if self.session is not session:
            return
        event = self.session_event(session, error)
        report = session.get("active") or session.get("target") is not None
        try:
            await self.close_session(clear=False)
        finally:
            if report:
                emit(event)

    async def watch_session(self, session):
        await session["dvt"].dtx.wait_disconnected()
        # Invalidate before waiting for an in-flight request's lock. Replugging
        # must never make this dead stream eligible for reuse.
        session["valid"] = False
        async with self.lock:
            await self.fail_session(session, "iPhone connection ended. Location state is unknown; reconnect to restore it.")

    async def keep_awake(self, rsd):
        """Ask the iPhone not to sleep while it holds a location over Wi-Fi.
        The screen still locks. Best effort: a refusal must not end a working location session."""
        while True:
            service = PowerAssertionService(rsd)
            try:
                while True:
                    async with asyncio.timeout(WIFI_ACK_TIMEOUT):
                        async with service.create_power_assertion("AMDPowerAssertionTypeWirelessSync", "Wraith", AWAKE_SECONDS):
                            pass
                    await asyncio.sleep(AWAKE_RENEW_SECONDS)
            except Exception as error:
                logging.warning("The iPhone did not accept the request to stay awake: %s", explain(error))
            finally:
                with suppress(Exception):
                    await asyncio.wait_for(service.close(), 2)
            await asyncio.sleep(AWAKE_RENEW_SECONDS)

    async def apply_target(self, session, target):
        # The pinned selector has only latitude/longitude, no timestamp argument.
        # The time below records the awaited reply, never a measured GPS fix.
        patient = session.get("active") and session.get("connection") == "wifi"
        await asyncio.wait_for(session["location"].set(target["latitude"], target["longitude"]),
                               timeout=self.wifi_acknowledgement_timeout if patient else self.acknowledgement_timeout)
        if not self.session_usable(session) or session.get("target") is not target:
            raise ConnectionError("iPhone connection ended before the location acknowledgement was accepted.")
        target["refreshCount"] += 1
        target["refreshedAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        return {"deviceId": f"ios:{session['udid']}", "sessionId": target["sessionId"],
                "generation": target["generation"], "latitude": target["latitude"], "longitude": target["longitude"],
                "refreshedAt": target["refreshedAt"], "refreshCount": target["refreshCount"],
                "refreshIntervalMs": round(self.refresh_interval * 1000)}

    def new_target(self, params):
        lat, lon = params.get("latitude"), params.get("longitude")
        if (isinstance(lat, bool) or isinstance(lon, bool) or
            not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)) or
            not math.isfinite(lat) or not math.isfinite(lon) or abs(lat) > 90 or abs(lon) > 180):
            raise ValueError("Invalid latitude or longitude.")
        session_id = params.get("sessionId")
        if session_id is not None and (not isinstance(session_id, str) or len(session_id) > 200):
            raise ValueError("Invalid location session identifier.")
        self.target_sequence += 1
        return {"latitude": lat, "longitude": lon, "sessionId": session_id,
                "generation": params.get("generation", self.target_sequence), "refreshCount": 0}

    async def retarget(self, session, target):
        # Replace the whole intent while holding the same lock as refresh.
        # A prior coordinate can never be sent after this update begins.
        session["target"] = target
        try:
            acknowledged = await self.apply_target(session, target)
            session["active"] = True
            if not session.get("refresher") or session["refresher"].done():
                session["refresher"] = asyncio.create_task(self.refresh_session(session))
            return {"applied": True, **acknowledged}
        except BaseException:
            await self.fail_session(session, "Location update failed. Location state is unknown; reconnect to restore it.")
            raise

    async def refresh_session(self, session):
        while True:
            await asyncio.sleep(self.refresh_interval)
            async with self.lock:
                if self.session is not session or not session.get("active"):
                    return
                try:
                    if not self.session_usable(session):
                        raise ConnectionError("iPhone developer transport is closed.")
                    acknowledged = await self.apply_target(session, session["target"])
                    emit({"event": "location-refreshed", **acknowledged})
                except Exception as error:
                    await self.fail_session(session, f"iPhone location refresh failed ({explain(error)}). Location state is unknown; reconnect to retry.")
                    return

    async def close_session(self, clear):
        session, self.session = self.session, None
        if not session:
            return
        session["valid"] = False
        tasks = [session[name] for name in ("watcher", "refresher", "awake")
                 if session.get(name) and session[name] is not asyncio.current_task()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            if clear and session["active"]:
                await asyncio.wait_for(session["location"].clear(), self.acknowledgement_timeout)
                session["active"] = False
        finally:
            try:
                await asyncio.wait_for(session["stack"].aclose(), 8)
            except BaseException as error:
                # Upstream owns a process-global tunnel singleton. If its cleanup
                # fails, a fresh process is required before any reconnect attempt.
                self.transport_error = error
                raise

    def owns(self, session, udid):
        return bool(session) and session["udid"] == udid and session.get("connection", "usb") == CONNECTION.get()

    async def clear_location(self, udid):
        session, cleared = self.session, False
        if self.owns(session, udid) and self.session_usable(session):
            # The live stream takes the restore command at once. Looking the iPhone up
            # again first could fail, and that would close the stream without restoring.
            try:
                await asyncio.wait_for(session["location"].clear(), self.acknowledgement_timeout)
                cleared = True
                session["active"] = False
            except Exception as error:
                logging.warning("The live connection did not take the restore command: %s", explain(error))
            await self.close_session(clear=False)
            if cleared:
                return
        session = await self.connect(udid)
        try:
            await asyncio.wait_for(session["location"].clear(), self.acknowledgement_timeout)
            session["active"] = False
        except BaseException:
            emit(self.session_event(session, "Restore command failed. Location state is unknown; reconnect to restore it."))
            raise
        finally:
            await self.close_session(clear=False)

    def stop_refresh(self):
        # A refresh can wait WIFI_ACK_TIMEOUT for a dozing iPhone. Only requests that send
        # the phone nothing may cut it short: a restore needs to know that it is listening.
        if self.session and self.session.get("refresher"):
            self.session["refresher"].cancel()

    async def dispatch(self, method, params):
        connection = params.get("connection", "usb")
        if connection not in ("usb", "wifi"):
            raise ValueError("Choose USB or Wi-Fi.")
        target = tailscale_target(params)
        token = CONNECTION.set(connection)
        target_token = TAILSCALE.set(target)
        try:
            return await self._dispatch(method, params)
        finally:
            TAILSCALE.reset(target_token)
            CONNECTION.reset(token)

    async def _dispatch(self, method, params):
        if method == "status":
            version = importlib.metadata.version("pymobiledevice3")
            return {"available": version == PINNED_VERSION, "message": f"iPhone support {version}; iOS 17.4+ over USB or paired Wi-Fi.",
                    "protocolVersion": PROTOCOL_VERSION, "tailscale": encrypted_tunnel_works()}
        # Discovery opens independent lockdown connections. It
        # must not pause the persistent DVT refresh loop behind slow trust probes.
        if method == "discover":
            return await self.discover()
        # Enabling Wi-Fi does the same, and its second pairing can take 20 seconds.
        if method == "enable-wifi":
            return await self.enable_wifi(params.get("udid"))
        restoring = params.get("restore", True) is not False
        if (method == "shutdown" and not restoring) or (method == "reset" and self.session and self.session["udid"] == params.get("udid")):
            self.stop_refresh()
        async with self.lock:
            if method == "prepare":
                service, route_error = await self.tailscale_service(params.get("udid"))
                if service is not None:
                    # The developer image is checked through the tunnel when a location is set.
                    await service.close()
                    return {"ready": True, "message": "iPhone is reachable through its saved address."}
                try:
                    return await self.prepare(params.get("udid"))
                except OSError:
                    if route_error:
                        raise route_error
                    raise
            if method == "set":
                target = self.new_target(params)
                session = await self.connect(params.get("udid"))
                return await self.retarget(session, target)
            if method == "update":
                # Route, wander and drift steps move an already-acknowledged stream.
                # Each device reply proves the stream works, so skip connect()'s
                # lockdown probe: over Wi-Fi it is a two-second Bonjour search.
                target = self.new_target(params)
                session = self.session
                if not self.owns(session, params.get("udid")) or not session.get("active"):
                    raise ConnectionError("The iPhone location session is no longer active. Reconnect this phone.")
                if not self.session_usable(session):
                    await self.fail_session(session, "iPhone developer connection ended. Location state is unknown.")
                    raise ConnectionError("iPhone developer connection ended. Location state is unknown.")
                return await self.retarget(session, target)
            if method == "clear":
                await self.clear_location(params.get("udid"))
                return {"cleared": True, "message": "Restore command sent to the iPhone."}
            if method == "reset":
                if self.session and self.session["udid"] != params.get("udid"):
                    raise ValueError("The selected iPhone does not own the current session.")
                await self.close_session(clear=False)
                if self.transport_error:
                    raise RuntimeError("iPhone transport cleanup failed; restart the sidecar before reconnecting.")
                return {"reset": True, "message": "Developer transport closed; the next request creates a fresh connection."}
            if method == "shutdown":
                # A normal quit may explicitly preserve an unresolved session journal
                # without sending another restore command. Closing the transport does
                # not guarantee the OS will retain (or clear) the simulated location.
                await self.close_session(clear=restoring)
                return {"stopped": True}
            raise ValueError("Unknown iPhone operation.")


async def answer(bridge, request):
    try:
        result = await bridge.dispatch(request.get("method"), request.get("params", {}))
        emit({"id": request.get("id"), "ok": True, "result": result})
    except Exception as error:
        emit({"id": request.get("id"), "ok": False, "error": explain(error)})


async def main():
    bridge = Bridge()
    # Requests run as tasks, so quitting is heard while another request waits for the iPhone.
    # They take the bridge's lock in the order they arrived.
    running = set()
    try:
        while True:
            line = await asyncio.to_thread(sys.stdin.readline)
            if not line:
                break
            request = {}
            try:
                if len(line) > 32768:
                    raise ValueError("Request is too large.")
                request = json.loads(line)
                if not isinstance(request, dict) or not isinstance(request.get("params", {}), dict):
                    request = {}
                    raise ValueError("Invalid request.")
            except Exception as error:
                emit({"id": request.get("id"), "ok": False, "error": explain(error)})
                continue
            if request.get("method") == "shutdown":
                if request.get("params", {}).get("restore", True) is False:
                    for task in running:
                        task.cancel()
                await answer(bridge, request)
                break
            task = asyncio.create_task(answer(bridge, request))
            running.add(task)
            task.add_done_callback(running.discard)
        if running:
            await asyncio.wait(running, timeout=WIFI_ACK_TIMEOUT + PROBE_TIMEOUT)
    finally:
        for task in running:
            task.cancel()
        with suppress(Exception):
            await asyncio.wait_for(bridge.close_session(clear=True), 8)


if __name__ == "__main__":
    if importlib.metadata.version("pymobiledevice3") != PINNED_VERSION:
        raise RuntimeError(f"This bridge requires pymobiledevice3 {PINNED_VERSION}.")
    asyncio.run(main())

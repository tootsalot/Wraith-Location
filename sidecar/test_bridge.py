"""Protocol behavior tests; all USB and location calls are replaced, no phone access."""
import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import ios_bridge as bridge_module


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    async def wait_until(self, predicate):
        # Windows timers can have a 15 ms granularity. Assert completion, not
        # how many 5 ms sleeps a loaded CI host happens to fit into 40 ms.
        async with asyncio.timeout(2):
            while not predicate():
                await asyncio.sleep(0.005)

    def connected_bridge(self, **kwargs):
        bridge = bridge_module.Bridge(**kwargs)
        disconnected = asyncio.Event()
        session = {"udid": "phone", "stack": AsyncExitStack(), "active": False, "valid": True,
                   "dvt": SimpleNamespace(dtx=SimpleNamespace(_closed=False, wait_disconnected=disconnected.wait)),
                   "location": SimpleNamespace(set=AsyncMock(), clear=AsyncMock()), "target": None}
        bridge.session = session
        bridge.connect = AsyncMock(return_value=session)
        self.addAsyncCleanup(bridge.close_session, False)
        return bridge, session, disconnected

    async def test_factory_forces_usb_exact_udid_and_no_autopair(self):
        lockdown = SimpleNamespace(paired=True, close=AsyncMock())
        with patch.object(bridge_module, "create_using_usbmux", new=AsyncMock(return_value=lockdown)) as create:
            with patch.object(bridge_module.CoreDeviceTunnelProxy, "create", new=AsyncMock(return_value="proxy")):
                result = await bridge_module.strict_usb_provider("00008030-0000000000000001", True, True)
        self.assertEqual(result, ("proxy", lockdown))
        self.assertEqual(create.await_args.kwargs["connection_type"], "USB")
        self.assertEqual(create.await_args.kwargs["serial"], "00008030-0000000000000001")
        self.assertFalse(create.await_args.kwargs["autopair"])

    async def test_set_does_not_ack_before_device_reply(self):
        bridge, session, _ = self.connected_bridge()
        reply = asyncio.Event()
        async def set_location(_lat, _lon):
            await reply.wait()
        session["location"].set = set_location
        task = asyncio.create_task(bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2}))
        await asyncio.sleep(0)
        self.assertFalse(task.done())
        self.assertFalse(session["active"])
        reply.set()
        self.assertEqual((await task)["applied"], True)
        self.assertTrue(session["active"])

    async def test_set_error_closes_session_and_reports_unknown(self):
        bridge = bridge_module.Bridge()
        closed = []
        stack = AsyncExitStack()
        stack.callback(lambda: closed.append(True))
        session = {"udid": "phone", "stack": stack, "active": False,
                   "location": SimpleNamespace(set=AsyncMock(side_effect=ConnectionError("USB lost")))}
        bridge.session = session
        bridge.connect = AsyncMock(return_value=session)
        with patch.object(bridge_module, "emit") as emit:
            with self.assertRaises(ConnectionError):
                await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
        self.assertIsNone(bridge.session)
        self.assertEqual(closed, [True])
        self.assertEqual(emit.call_args.args[0]["event"], "session-ended")

    async def test_shutdown_clears_before_closing(self):
        bridge = bridge_module.Bridge()
        calls = []
        async def clear():
            calls.append("clear")
        stack = AsyncExitStack()
        stack.callback(lambda: calls.append("close"))
        bridge.session = {"udid": "phone", "stack": stack, "active": True,
                          "location": SimpleNamespace(clear=clear)}
        await bridge.dispatch("shutdown", {})
        self.assertEqual(calls, ["clear", "close"])

    async def test_shutdown_without_restore_only_closes_transport(self):
        bridge = bridge_module.Bridge()
        calls = []
        async def clear():
            calls.append("clear")
        stack = AsyncExitStack()
        stack.callback(lambda: calls.append("close"))
        bridge.session = {"udid": "phone", "stack": stack, "active": True,
                          "location": SimpleNamespace(clear=clear)}
        await bridge.dispatch("shutdown", {"restore": False})
        self.assertEqual(calls, ["close"])
        # EOF's final best-effort cleanup cannot clear the already-closed session.
        await bridge.close_session(clear=True)
        self.assertEqual(calls, ["close"])

    async def test_invalid_coordinates_do_not_connect(self):
        bridge = bridge_module.Bridge()
        bridge.connect = AsyncMock()
        for latitude in [True, float("nan"), 100, "1"]:
            with self.assertRaises(ValueError):
                await bridge.dispatch("set", {"udid": "phone", "latitude": latitude, "longitude": 0})
        bridge.connect.assert_not_awaited()

    async def test_discovery_excludes_network_devices_before_opening(self):
        bridge = bridge_module.Bridge()
        with patch.object(bridge_module.usbmux, "list_devices", new=AsyncMock(return_value=[
            SimpleNamespace(serial="network-phone", connection_type="Network")])):
            with patch.object(bridge_module, "usb_lockdown", new=AsyncMock()) as connect:
                self.assertEqual(await bridge.discover(), [])
                connect.assert_not_awaited()

    async def test_periodic_refresh_acknowledges_only_after_reply(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        started, reply = asyncio.Event(), asyncio.Event()
        calls = []
        async def set_location(lat, lon):
            calls.append((lat, lon))
            if len(calls) == 2:
                started.set()
                await reply.wait()
        session["location"].set = set_location
        with patch.object(bridge_module, "emit") as emit:
            initial = await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "intent-1"})
            self.assertEqual(initial["refreshCount"], 1)
            await asyncio.wait_for(started.wait(), 0.5)
            emit.assert_not_called()
            reply.set()
            for _ in range(100):
                if emit.called:
                    break
                await asyncio.sleep(0.001)
            event = emit.call_args.args[0]
            self.assertEqual(event["event"], "location-refreshed")
            self.assertEqual(event["sessionId"], "intent-1")
            self.assertEqual(event["refreshCount"], 2)
            self.assertTrue(event["refreshedAt"].endswith("Z"))
            await bridge.close_session(False)

    async def test_update_waits_for_refresh_and_never_sends_old_target_after_update(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        started, reply = asyncio.Event(), asyncio.Event()
        calls, concurrent = [], 0
        async def set_location(lat, lon):
            nonlocal concurrent
            concurrent += 1
            self.assertEqual(concurrent, 1)
            calls.append((lat, lon))
            if len(calls) == 2:
                started.set()
                await reply.wait()
            concurrent -= 1
        session["location"].set = set_location
        with patch.object(bridge_module, "emit") as emit:
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "old"})
            await asyncio.wait_for(started.wait(), 0.5)
            update = asyncio.create_task(bridge.dispatch("set", {"udid": "phone", "latitude": 3, "longitude": 4, "sessionId": "new"}))
            await asyncio.sleep(0)
            self.assertFalse(update.done())
            reply.set()
            result = await update
            self.assertEqual(result["sessionId"], "new")
            self.assertEqual(result["refreshCount"], 1)
            emit.reset_mock()
            await self.wait_until(lambda: len(emit.call_args_list) >= 2)
            await bridge.close_session(False)
            self.assertTrue(emit.called)
            self.assertTrue(all(call.args[0]["sessionId"] == "new" for call in emit.call_args_list))
        self.assertEqual(calls[:3], [(1, 2), (1, 2), (3, 4)])
        self.assertTrue(all(point == (3, 4) for point in calls[3:]))

    async def test_clear_serializes_with_inflight_refresh_and_stops_loop(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        started, reply = asyncio.Event(), asyncio.Event()
        calls = []
        async def set_location(_lat, _lon):
            calls.append("set")
            if len(calls) == 2:
                started.set()
                await reply.wait()
        async def clear_location():
            calls.append("clear")
        session["location"] = SimpleNamespace(set=set_location, clear=clear_location)
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            await asyncio.wait_for(started.wait(), 0.5)
            clearing = asyncio.create_task(bridge.dispatch("clear", {"udid": "phone"}))
            await asyncio.sleep(0)
            self.assertFalse(clearing.done())
            reply.set()
            self.assertTrue((await clearing)["cleared"])
            await asyncio.sleep(0.03)
        self.assertEqual(calls, ["set", "set", "clear"])
        self.assertIsNone(bridge.session)
        self.assertTrue(session["refresher"].done())

    async def test_refresh_timeout_closes_session_and_reports_matching_intent_once(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01, acknowledgement_timeout=0.02)
        calls = 0
        cancelled = asyncio.Event()
        async def set_location(_lat, _lon):
            nonlocal calls
            calls += 1
            if calls > 1:
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
        session["location"].set = set_location
        with patch.object(bridge_module, "emit") as emit:
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "stalled"})
            await asyncio.wait_for(cancelled.wait(), 0.5)
            await asyncio.wait_for(session["refresher"], 0.5)
            events = [call.args[0] for call in emit.call_args_list]
        self.assertIsNone(bridge.session)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["event"], "session-ended")
        self.assertEqual(events[0]["sessionId"], "stalled")
        self.assertEqual(calls, 2)

    async def test_disconnect_invalidates_before_lock_and_cannot_be_reused_after_replug(self):
        bridge, session, disconnected = self.connected_bridge()
        session["watcher"] = asyncio.create_task(bridge.watch_session(session))
        async with bridge.lock:
            disconnected.set()
            await asyncio.sleep(0)
            self.assertFalse(session["valid"])
            # Simulate a new USB phone while the old DVT close watcher waits.
            bridge.prepare = AsyncMock(side_effect=RuntimeError("fresh preparation reached"))
            with patch.object(bridge_module, "usb_lockdown", new=AsyncMock()) as usb_probe:
                with self.assertRaisesRegex(RuntimeError, "fresh preparation reached"):
                    await bridge_module.Bridge.connect(bridge, "phone")
                usb_probe.assert_not_awaited()
        self.assertIsNone(bridge.session)

    async def test_closed_dvt_flag_is_checked_without_waiting_for_disconnected_event(self):
        bridge, session, _ = self.connected_bridge()
        session["dvt"].dtx._closed = True
        bridge.prepare = AsyncMock(side_effect=RuntimeError("fresh preparation reached"))
        with self.assertRaisesRegex(RuntimeError, "fresh preparation reached"):
            await bridge_module.Bridge.connect(bridge, "phone")
        self.assertIsNone(bridge.session)

    async def test_reset_stops_refresh_and_closes_transport_without_clear(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
        self.assertTrue((await bridge.dispatch("reset", {"udid": "phone"}))["reset"])
        await asyncio.sleep(0.03)
        session["location"].set.assert_awaited_once()
        session["location"].clear.assert_not_awaited()
        self.assertTrue(session["refresher"].done())
        self.assertIsNone(bridge.session)

    async def test_discovery_does_not_hold_refresh_lock(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.01)
        discovery_started, discovery_reply = asyncio.Event(), asyncio.Event()
        async def discover():
            discovery_started.set()
            await discovery_reply.wait()
            return []
        bridge.discover = discover
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            listing = asyncio.create_task(bridge.dispatch("discover", {}))
            await discovery_started.wait()
            await self.wait_until(lambda: session["location"].set.await_count > 1)
            self.assertGreater(session["location"].set.await_count, 1)
            self.assertFalse(listing.done())
            discovery_reply.set()
            await listing
            await bridge.close_session(False)

    async def test_restore_uses_the_live_stream_and_reconnects_only_if_that_fails(self):
        for live_error in (None, ConnectionError("stream closed")):
            bridge, session, _ = self.connected_bridge(refresh_interval=60)
            fresh = {**session, "stack": AsyncExitStack(), "location": SimpleNamespace(clear=AsyncMock())}
            with patch.object(bridge_module, "emit"):
                await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
                bridge.connect = AsyncMock(return_value=fresh)
                session["location"].clear.side_effect = live_error
                if live_error:
                    with self.assertLogs(level="WARNING"):
                        self.assertTrue((await bridge.dispatch("clear", {"udid": "phone"}))["cleared"])
                else:
                    self.assertTrue((await bridge.dispatch("clear", {"udid": "phone"}))["cleared"])
            session["location"].clear.assert_awaited_once()
            self.assertEqual(bridge.connect.await_count, 1 if live_error else 0)
            self.assertEqual(fresh["location"].clear.await_count, 1 if live_error else 0)

    async def test_reset_and_quitting_do_not_wait_for_a_dozing_phone_but_restore_does(self):
        for method, params in (("reset", {"udid": "phone"}), ("shutdown", {"restore": False}), ("clear", {"udid": "phone"})):
            bridge, session, _ = self.connected_bridge(refresh_interval=0.01, acknowledgement_timeout=30)
            dozing, awake = asyncio.Event(), asyncio.Event()
            async def set_location(_lat, _lon):
                if session["active"]:
                    dozing.set()
                    await awake.wait()
            session["location"].set = set_location
            with patch.object(bridge_module, "emit"):
                await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
                await dozing.wait()
                request = asyncio.create_task(bridge.dispatch(method, params))
                if method == "clear":
                    await asyncio.sleep(0.03)
                    self.assertFalse(request.done())
                    session["location"].clear.assert_not_awaited()
                    awake.set()
                await asyncio.wait_for(request, 1)
            self.assertIsNone(bridge.session)

    async def test_reset_for_another_phone_leaves_the_refresh_running(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.005)
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            with self.assertRaisesRegex(ValueError, "does not own"):
                await bridge.dispatch("reset", {"udid": "another-phone"})
            sent = session["location"].set.await_count
            await self.wait_until(lambda: session["location"].set.await_count > sent)

    async def test_quitting_is_heard_while_another_request_waits(self):
        lines = iter(['{"id":1,"method":"prepare","params":{}}\n', "not json\n", '{"id":2,"method":"shutdown","params":{"restore":false}}\n'])
        with patch.object(bridge_module.Bridge, "prepare", lambda *_args: asyncio.sleep(3600)), \
                patch.object(bridge_module.sys, "stdin", SimpleNamespace(readline=lambda: next(lines))), \
                patch.object(bridge_module, "emit") as emit:
            await asyncio.wait_for(bridge_module.main(), 2)
        answers = [call.args[0] for call in emit.call_args_list]
        self.assertEqual([(item["id"], item["ok"]) for item in answers], [(None, False), (2, True)])

    async def test_one_iphone_that_drops_off_does_not_hide_the_others(self):
        def lockdown(udid):
            phone = AsyncMock(udid=udid, paired=True)
            phone.__aenter__.return_value = phone
            phone.__aexit__.return_value = None
            return phone
        async def devices(**_kwargs):
            yield "192.168.1.20", lockdown("first")
            yield "192.168.1.21", lockdown("second")
        bridge = bridge_module.Bridge()
        bridge.describe = AsyncMock(side_effect=[ConnectionError("gone"), {"id": "second"}])
        with patch.object(bridge_module, "get_mobdev2_lockdowns", devices), self.assertLogs(level="WARNING"):
            self.assertEqual(await bridge.dispatch("discover", {"connection": "wifi"}), [{"id": "second"}])

    async def test_failed_tunnel_cleanup_requires_process_restart_before_reuse(self):
        bridge, session, _ = self.connected_bridge()
        session["stack"] = SimpleNamespace(aclose=AsyncMock(side_effect=TimeoutError("stuck tunnel")))
        with self.assertRaises(TimeoutError):
            await bridge.close_session(False)
        self.assertIsNone(bridge.session)
        with self.assertRaisesRegex(RuntimeError, "restart the sidecar"):
            await bridge.dispatch("reset", {"udid": "phone"})
        with self.assertRaisesRegex(RuntimeError, "did not close completely"):
            await bridge_module.Bridge.connect(bridge, "phone")

    async def test_wifi_factory_uses_only_paired_exact_identity_and_closes_other_phones(self):
        wanted = "00008030-0000000000000001"
        other = SimpleNamespace(udid="00008030-0000000000000002", paired=True, close=AsyncMock())
        selected = SimpleNamespace(udid=wanted, paired=True, close=AsyncMock())
        options = []
        async def network_devices(**kwargs):
            options.append(kwargs)
            yield "192.168.1.21", other
            yield "192.168.1.20", selected
        token = bridge_module.CONNECTION.set("wifi")
        try:
            with patch.object(bridge_module, "get_mobdev2_lockdowns", network_devices), patch.object(bridge_module, "usb_lockdown", AsyncMock()) as usb:
                proxy = SimpleNamespace(_service=SimpleNamespace(socket=MagicMock()))
                with patch.object(bridge_module.CoreDeviceTunnelProxy, "create", AsyncMock(return_value=proxy)):
                    self.assertEqual(await bridge_module.strict_usb_provider(wanted, True, True), (proxy, selected))
                usb.assert_not_awaited()
            self.assertTrue(options[0]["only_paired"])
            other.close.assert_awaited_once()
            selected.close.assert_not_awaited()
        finally:
            bridge_module.CONNECTION.reset(token)

    async def test_wifi_missing_phone_never_falls_back_to_usb(self):
        async def network_devices(**kwargs):
            if False:
                yield None
        token = bridge_module.CONNECTION.set("wifi")
        try:
            with patch.object(bridge_module, "get_mobdev2_lockdowns", network_devices), patch.object(bridge_module, "usb_lockdown", AsyncMock()) as usb:
                with self.assertRaisesRegex(ConnectionError, "not found on Wi-Fi"):
                    await bridge_module.connection_lockdown("00008030-0000000000000001")
                usb.assert_not_awaited()
        finally:
            bridge_module.CONNECTION.reset(token)

    async def test_wifi_requests_keep_streaming_and_clear_the_session(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.005)
        with patch.object(bridge_module, "emit"):
            await bridge.dispatch("set", {"udid": "phone", "connection": "wifi", "latitude": 1, "longitude": 2})
            await self.wait_until(lambda: session["location"].set.await_count >= 4)
            self.assertGreaterEqual(session["location"].set.await_count, 4)
            await bridge.dispatch("set", {"udid": "phone", "connection": "wifi", "latitude": 3, "longitude": 4})
            await asyncio.sleep(0.02)
            self.assertEqual(session["location"].set.await_args.args, (3, 4))
            await bridge.dispatch("clear", {"udid": "phone", "connection": "wifi"})
            self.assertIsNone(bridge.session)
            session["location"].clear.assert_awaited_once()
        self.assertEqual(bridge_module.CONNECTION.get(), "usb")

    async def test_a_dozing_wifi_phone_keeps_its_session_but_a_silent_usb_phone_does_not(self):
        for connection, survives in (("wifi", True), ("usb", False)):
            bridge, session, _ = self.connected_bridge(refresh_interval=60, acknowledgement_timeout=0.05, wifi_acknowledgement_timeout=5)
            session["connection"] = connection
            params = {"udid": "phone", "connection": connection, "latitude": 1, "longitude": 2}
            with patch.object(bridge_module, "emit") as emit:
                await bridge.dispatch("set", params)
                async def doze(_lat, _lon):
                    await asyncio.sleep(0.3)
                session["location"].set = doze
                if survives:
                    self.assertTrue((await bridge.dispatch("update", params))["applied"])
                    self.assertIs(bridge.session, session)
                    emit.assert_not_called()
                else:
                    with self.assertRaises(TimeoutError):
                        await bridge.dispatch("update", params)
                    self.assertIsNone(bridge.session)

    async def test_wifi_patience_ends_and_never_covers_the_first_location(self):
        for active in (True, False):
            bridge, session, _ = self.connected_bridge(refresh_interval=60, acknowledgement_timeout=0.05,
                                                       wifi_acknowledgement_timeout=0.15 if active else 60)
            session["connection"], session["active"] = "wifi", active
            async def silent(_lat, _lon):
                await asyncio.Event().wait()
            session["location"].set = silent
            with patch.object(bridge_module, "emit") as emit:
                with self.assertRaises(TimeoutError):
                    await asyncio.wait_for(bridge.dispatch("set", {"udid": "phone", "connection": "wifi", "latitude": 1, "longitude": 2}), 3)
            self.assertIsNone(bridge.session)
            self.assertEqual(emit.call_args.args[0]["event"], "session-ended")

    async def test_stay_awake_request_is_renewed_and_survives_a_refusal(self):
        requests, closed = [], []
        class Assertions:
            def __init__(self, rsd):
                self.rsd = rsd
            @asynccontextmanager
            async def create_power_assertion(self, kind, name, timeout):
                requests.append((self.rsd, kind, name, timeout))
                if len(requests) == 2:
                    raise ConnectionError("refused")
                yield
            async def close(self):
                closed.append(True)
        with patch.object(bridge_module, "PowerAssertionService", Assertions), patch.object(bridge_module, "AWAKE_RENEW_SECONDS", 0.005), \
                self.assertLogs(level="WARNING"):
            task = asyncio.create_task(bridge_module.Bridge().keep_awake("phone tunnel"))
            await self.wait_until(lambda: len(requests) >= 4)
            self.assertEqual(closed, [True])
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(set(requests), {("phone tunnel", "AMDPowerAssertionTypeWirelessSync", "Wraith", 180)})
        self.assertEqual(closed, [True, True])

    async def test_update_retargets_the_live_stream_without_reconnecting(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=60)
        session["connection"] = "wifi"
        with patch.object(bridge_module, "emit"), patch.object(bridge_module, "connection_lockdown", AsyncMock()) as probe:
            await bridge.dispatch("set", {"udid": "phone", "connection": "wifi", "latitude": 1, "longitude": 2, "sessionId": "live"})
            result = await bridge.dispatch("update", {"udid": "phone", "connection": "wifi", "latitude": 3, "longitude": 4, "sessionId": "live"})
            probe.assert_not_awaited()
        self.assertTrue(result["applied"])
        self.assertEqual(bridge.connect.await_count, 1)
        self.assertEqual(session["location"].set.await_args.args, (3, 4))
        self.assertEqual(session["target"]["latitude"], 3)

    async def test_update_without_a_live_session_fails_fast(self):
        bridge = bridge_module.Bridge()
        with self.assertRaisesRegex(ConnectionError, "no longer active"):
            await bridge.dispatch("update", {"udid": "phone", "latitude": 1, "longitude": 2})
        bridge, session, _ = self.connected_bridge(refresh_interval=60)
        with patch.object(bridge_module, "emit"):
            with self.assertRaisesRegex(ConnectionError, "no longer active"):
                await bridge.dispatch("update", {"udid": "phone", "latitude": 1, "longitude": 2})
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            for params in ({"udid": "another-phone"}, {"udid": "phone", "connection": "wifi"}):
                with self.assertRaisesRegex(ConnectionError, "no longer active"):
                    await bridge.dispatch("update", {**params, "latitude": 3, "longitude": 4})
        self.assertEqual(session["location"].set.await_args.args, (1, 2))

    async def test_update_on_a_closed_stream_ends_the_session(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=60)
        with patch.object(bridge_module, "emit") as emit:
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2, "sessionId": "live"})
            session["dvt"].dtx._closed = True
            with self.assertRaisesRegex(ConnectionError, "connection ended"):
                await bridge.dispatch("update", {"udid": "phone", "latitude": 3, "longitude": 4, "sessionId": "live"})
        self.assertIsNone(bridge.session)
        self.assertEqual(emit.call_args.args[0]["event"], "session-ended")
        self.assertEqual(session["location"].set.await_count, 1)

    async def test_enabling_wifi_uses_usb_trust_and_caches_pair_record(self):
        bridge = bridge_module.Bridge()
        lockdown = AsyncMock()
        lockdown.paired = True
        lockdown.__aenter__.return_value = lockdown
        with patch.object(bridge_module, "usb_lockdown", AsyncMock(return_value=lockdown)) as usb:
            result = await bridge.dispatch("enable-wifi", {"udid": "00008030-0000000000000001"})
            self.assertTrue(result["enabled"])
            usb.assert_awaited_once_with("00008030-0000000000000001", autopair=True)
            lockdown.save_pair_record.assert_awaited_once()
            lockdown.set_enable_wifi_connections.assert_awaited_once_with(True)

    async def test_enabling_wifi_preserves_same_phone_usb_stream(self):
        bridge, session, _ = self.connected_bridge(refresh_interval=0.005)
        lockdown = AsyncMock()
        lockdown.paired = True
        lockdown.__aenter__.return_value = lockdown
        with patch.object(bridge_module, "emit"), patch.object(bridge_module, "usb_lockdown", AsyncMock(return_value=lockdown)):
            await bridge.dispatch("set", {"udid": "phone", "latitude": 1, "longitude": 2})
            await bridge.dispatch("enable-wifi", {"udid": "phone"})
            await self.wait_until(lambda: session["location"].set.await_count >= 3)
            self.assertIs(bridge.session, session)
            self.assertGreaterEqual(session["location"].set.await_count, 3)
            session["location"].clear.assert_not_awaited()
            with self.assertRaisesRegex(RuntimeError, "owns the USB session"):
                await bridge.dispatch("enable-wifi", {"udid": "another-phone"})

    async def test_wifi_discovery_deduplicates_and_closes_connections(self):
        bridge = bridge_module.Bridge()
        lockdown = AsyncMock()
        lockdown.udid = "00008030-0000000000000001"
        lockdown.paired = True
        lockdown.__aenter__.return_value = lockdown
        async def devices(**kwargs):
            yield "192.168.1.20", lockdown
            yield "fe80::1", lockdown
        bridge.describe = AsyncMock(return_value={"id": "phone", "connection": "wifi"})
        with patch.object(bridge_module, "get_mobdev2_lockdowns", devices):
            result = await bridge.dispatch("discover", {"connection": "wifi"})
        self.assertEqual(len(result), 1)
        self.assertEqual(lockdown.__aexit__.await_count, 2)

    PHONE = "00008030-0000000000000001"
    TAILSCALE = {"host": "100.64.0.2", "udid": PHONE, "name": "Test phone", "osVersion": "27.0"}

    def tailscale_ready(self, paired=True):
        for item in (patch.object(bridge_module, "tailscale_running", return_value=True),
                     patch.object(bridge_module, "iter_remote_paired_identifiers", lambda: [self.PHONE] if paired else [])):
            item.start()
            self.addCleanup(item.stop)

    async def no_bonjour(self, **_kwargs):
        if False:
            yield None

    def test_only_tailscale_addresses_are_accepted(self):
        for host in ("192.168.1.20", "100.128.0.1", "phone.example", "100.64.0.2/x", "", 7):
            with self.assertRaises(ValueError):
                bridge_module.tailscale_target({"tailscale": {**self.TAILSCALE, "host": host}})
        for host in ("100.64.0.2", "100.127.255.254", "fd7a:115c:a1e0::5"):
            self.assertEqual(bridge_module.tailscale_target({"tailscale": {**self.TAILSCALE, "host": host}})["host"], host)
        self.assertIsNone(bridge_module.tailscale_target({"connection": "wifi"}))

    async def test_tailscale_address_is_never_dialled_while_tailscale_is_off(self):
        with patch.object(bridge_module, "tailscale_running", return_value=False), \
                patch.object(bridge_module.asyncio, "open_connection", AsyncMock()) as dial:
            with self.assertRaisesRegex(ConnectionError, "Neither Tailscale nor Nord Meshnet is connected"):
                await bridge_module.TailscaleRoute().open(self.TAILSCALE)
        dial.assert_not_awaited()

    def test_only_a_tunnel_counts_as_connected_not_a_network_with_the_same_addresses(self):
        def adapter(name, description, address):
            v4 = "." in address
            return SimpleNamespace(name=name, nice_name=description, ips=[SimpleNamespace(is_IPv4=v4, ip=address if v4 else (address, 0, 0))])
        for platform, name, description, link, expected in (
                ("win32", "{1}", "Tailscale Tunnel", None, True), ("win32", "{2}", "NordLynx Tunnel", None, True),
                ("win32", "{3}", "Intel(R) Ethernet Controller", None, False), ("win32", "{4}", "Wireless LAN Card", None, False),
                ("darwin", "utun4", "utun4", None, True), ("darwin", "en0", "en0", None, False),
                ("linux", "tailscale0", "tailscale0", "65534", True), ("linux", "nordlynx", "nordlynx", "65534", True),
                ("linux", "wlan0", "wlan0", "1", False)):
            for address in ("100.64.0.9", "fd7a:115c:a1e0::9"):
                probe = MagicMock()
                probe.__enter__.return_value.getsockname.return_value = (address, 5000)
                with self.subTest(platform=platform, name=name, address=address), \
                        patch.object(bridge_module.sys, "platform", platform), \
                        patch.object(bridge_module.socket, "socket", return_value=probe), \
                        patch.object(bridge_module, "link_type", return_value=link), \
                        patch.object(bridge_module.ifaddr, "get_adapters", return_value=[
                            adapter("other", "Tailscale Tunnel", "169.254.1.1"), adapter(name, description, address)]):
                    self.assertIs(bridge_module.tailscale_running("100.64.0.2"), expected)

    def test_pairing_accepts_only_the_right_proof(self):
        from srptools import SRPContext, SRPServerSession
        from srptools.constants import PRIME_3072, PRIME_3072_GEN
        import hashlib
        def context(pin):
            return SRPContext("Pair-Setup", password=pin, prime=PRIME_3072, generator=PRIME_3072_GEN, hash_func=hashlib.sha512)
        salt = "80" + "11" * 15
        for pin in ("000000", "123456"):
            server_context = context(pin)
            verifier = server_context.get_common_password_verifier(server_context.get_common_password_hash(bytes.fromhex(salt)))
            phone = SRPServerSession(server_context, password_verifier=verifier)
            computer = bridge_module.tunnel_service.SRPClientSession(context("000000"))
            computer.process(phone.public, salt)
            phone.process(computer.public, salt)
            # Exactly how the pinned library passes the phone's reply.
            reply = bytes.fromhex(phone.key_proof_hash).hex().encode()
            if pin == "000000":
                self.assertTrue(computer.verify_proof(reply))
            else:
                with self.assertRaisesRegex(ConnectionError, "pairing secret"):
                    computer.verify_proof(reply)
            with self.assertRaisesRegex(ConnectionError, "pairing secret"):
                computer.verify_proof(b"")

    async def test_silent_tailscale_phone_answers_quickly_and_searches_only_once(self):
        self.tailscale_ready()
        async def silent(_host, _port):
            await asyncio.sleep(3600)
        route = bridge_module.TailscaleRoute()
        loop = asyncio.get_running_loop()
        with patch.object(bridge_module.asyncio, "open_connection", silent), \
                patch.multiple(bridge_module, ROUTE_TIMEOUT=0.05, SEARCH_CONNECT_TIMEOUT=0.01, SEARCH_WORKERS=5, LAST_PORT=49152 + 20):
            started = loop.time()
            with self.assertRaisesRegex(ConnectionError, "searching"):
                await route.open(self.TAILSCALE)
            self.assertLess(loop.time() - started, 1)
            await route.search
            finished = route.search
            for _ in range(2):
                with self.assertRaisesRegex(ConnectionError, "on Wi-Fi, not cellular, with Tailscale or Meshnet on"):
                    await route.open(self.TAILSCALE)
            self.assertIs(route.search, finished)
            route.allow_search("100.64.0.2")
            with self.assertRaisesRegex(ConnectionError, "searching"):
                await route.open(self.TAILSCALE)
            await route.search

    async def test_moved_port_is_found_in_the_background_and_reused(self):
        self.tailscale_ready()
        async def dial(_host, port):
            if port not in (49160, 49170):
                raise ConnectionRefusedError()
            return None, SimpleNamespace(close=lambda: None, wait_closed=AsyncMock())
        attempts = []
        class Service:
            def __init__(self, _udid, _host, port):
                self.port = port
            async def connect(self, autopair):
                attempts.append((self.port, autopair))
                if self.port != 49170:
                    raise ConnectionResetError("another service")
            async def close(self):
                pass
        route = bridge_module.TailscaleRoute()
        with patch.object(bridge_module.asyncio, "open_connection", dial), \
                patch.multiple(bridge_module, RemotePairingTunnelService=Service, SEARCH_WORKERS=5, LAST_PORT=49152 + 100):
            with self.assertRaisesRegex(ConnectionError, "searching"):
                await route.open(self.TAILSCALE)
            await route.search
            self.assertEqual((await route.open(self.TAILSCALE)).port, 49170)
        self.assertIn((49160, False), attempts)
        self.assertTrue(all(autopair is False for _, autopair in attempts))

    async def test_tailscale_discovery_reports_why_and_still_offers_local_wifi(self):
        self.tailscale_ready(paired=False)
        bridge = bridge_module.Bridge()
        params = {"connection": "wifi", "tailscale": self.TAILSCALE}
        with patch.object(bridge_module, "get_mobdev2_lockdowns", self.no_bonjour):
            [phone] = await bridge.dispatch("discover", params)
        self.assertEqual((phone["state"], phone["serial"]), ("offline", self.PHONE))
        self.assertIn("Switch to Wi-Fi", phone["detail"])
        local = {"serial": self.PHONE, "state": "ready", "detail": "Wi-Fi connected."}
        other = {"serial": "another-phone", "state": "ready"}
        bridge.discover_direct = AsyncMock(return_value=[local, other])
        self.assertEqual(await bridge.dispatch("discover", params), [local, other])
        bridge.route.open = AsyncMock(return_value=SimpleNamespace(close=AsyncMock()))
        phone, second = await bridge.dispatch("discover", params)
        self.assertEqual((phone["name"], phone["state"], phone["detail"], second), ("Test phone", "ready", "Connected through the saved iPhone address.", other))
        bridge.discover_direct = AsyncMock(side_effect=OSError("no local network"))
        [phone] = await bridge.dispatch("discover", params)
        self.assertEqual(phone["state"], "ready")

    async def test_without_a_saved_address_wifi_never_pairs_or_dials_tailscale(self):
        lockdown = AsyncMock(paired=True)
        lockdown.__aenter__.return_value = lockdown
        bridge = bridge_module.Bridge()
        bridge.route.open = AsyncMock()
        with patch.object(bridge_module, "usb_lockdown", AsyncMock(return_value=lockdown)), \
                patch.object(bridge_module, "get_mobdev2_lockdowns", self.no_bonjour), \
                patch.object(bridge_module, "encrypted_tunnel_works", return_value=True), \
                patch.object(bridge_module, "pair_for_tailscale", AsyncMock()) as pair:
            self.assertNotIn("tailscale", await bridge.dispatch("enable-wifi", {"udid": self.PHONE}))
            self.assertEqual(await bridge.dispatch("discover", {"connection": "wifi"}), [])
            pair.assert_not_awaited()
            bridge.route.open.assert_not_awaited()
            result = await bridge.dispatch("enable-wifi", {"udid": self.PHONE, "tailscale": self.TAILSCALE})
            self.assertEqual(result["tailscale"], {"paired": True})
            pair.reset_mock()
            with patch.object(bridge_module, "encrypted_tunnel_works", return_value=False):
                result = await bridge.dispatch("enable-wifi", {"udid": self.PHONE, "tailscale": self.TAILSCALE})
            self.assertIn("cannot open the encrypted connection", result["tailscale"]["error"])
            pair.assert_not_awaited()
            pair.side_effect = TimeoutError()
            result = await bridge.dispatch("enable-wifi", {"udid": self.PHONE, "tailscale": self.TAILSCALE})
            self.assertTrue(result["enabled"])
            self.assertFalse(result["tailscale"]["paired"])

    async def test_tailscale_session_uses_its_own_tunnel_checks_identity_and_skips_lockdown(self):
        for connected in (self.PHONE, "00008030-0000000000000002"):
            service = SimpleNamespace(close=AsyncMock())
            bridge = bridge_module.Bridge()
            bridge.route.open = AsyncMock(return_value=service)
            bridge.ensure_image = AsyncMock()
            providers = []
            class Tunnel:
                rsd = object()
                def __init__(self, **_kwargs):
                    pass
                async def __aenter__(self):
                    providers.append(await bridge_module.strict_usb_provider(BridgeTests.PHONE, False))
                    return SimpleNamespace(udid=connected)
                async def __aexit__(self, *_args):
                    pass
            class Service:
                def __init__(self, _value):
                    self.dtx = SimpleNamespace(_closed=False, wait_disconnected=asyncio.Event().wait)
                    self.set = AsyncMock()
                async def __aenter__(self):
                    return self
                async def __aexit__(self, *_args):
                    pass
            params = {"connection": "wifi", "tailscale": self.TAILSCALE, "udid": self.PHONE, "latitude": 1, "longitude": 2}
            awake = AsyncMock()
            with patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", Tunnel), patch.object(bridge, "keep_awake", awake), \
                    patch.object(bridge_module, "DvtProvider", Service), patch.object(bridge_module, "LocationSimulation", Service), \
                    patch.object(bridge_module, "connection_lockdown", AsyncMock(side_effect=AssertionError("lockdown"))), \
                    patch.object(bridge_module, "emit"):
                if connected != self.PHONE:
                    with self.assertRaisesRegex(RuntimeError, "does not match"):
                        await bridge.dispatch("set", params)
                    service.close.assert_awaited()
                    continue
                self.assertTrue((await bridge.dispatch("set", params))["applied"])
                self.assertTrue((await bridge.dispatch("set", {**params, "latitude": 3}))["applied"])
                bridge.route.open.assert_awaited_once()
                bridge.ensure_image.assert_awaited_once()
                await bridge.close_session(False)
            awake.assert_called_once()
            self.assertEqual(providers, [(service, None)])
            service.close.assert_awaited()

    def image_mounter(self, error, mounted=False):
        mounter = MagicMock(is_image_mounted=AsyncMock(return_value=mounted), mount=AsyncMock(side_effect=error))
        mounter.__aenter__ = AsyncMock(return_value=mounter)
        mounter.__aexit__ = AsyncMock(return_value=None)
        return mounter

    async def test_pinned_library_raises_key_error_for_an_iphone_its_image_does_not_list(self):
        from pymobiledevice3.services.mobile_image_mounter import request_personalization_manifest
        manifest = {"BuildIdentities": [{"ApBoardID": "0x01", "ApChipID": "0x02"}, {"Cryptex1,ChipID": "0xFF10"}]}
        with self.assertRaises(KeyError) as caught:
            await request_personalization_manifest(manifest, {"BoardId": 3, "ChipID": 4}, 1, b"")
        self.assertEqual(caught.exception.args, ("ApBoardID",))

    async def test_iphone_missing_from_the_usual_image_gets_the_general_one_through_a_tunnel(self):
        class Rsd:
            udid, product_version = self.PHONE, "27.2"
        rsd, installer = Rsd(), SimpleNamespace(auto_install_ddi=AsyncMock())
        tunnel = SimpleNamespace(aopen=AsyncMock(return_value=rsd), aclose=AsyncMock())
        usb = SimpleNamespace(udid=self.PHONE, product_version="27.2")
        unlisted = KeyError("ApBoardID")
        with patch.object(bridge_module, "fetch_personalized_ddi", return_value=("image", "manifest", "cache")), \
                patch.object(bridge_module, "fetch_cryptex_ddi", return_value="files") as fetch, \
                patch.object(bridge_module, "RemoteServiceDiscoveryService", Rsd), \
                patch.object(bridge_module, "CryptexdService", return_value=installer) as service, \
                patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", return_value=tunnel) as opened, \
                patch.object(bridge_module, "PersonalizedImageMounter") as mounters:
            bridge = bridge_module.Bridge()
            # A listed iPhone, or one that already has its files, never reaches the new path.
            for mounter in (self.image_mounter(None), self.image_mounter(unlisted, mounted=True)):
                mounters.return_value = mounter
                await bridge.ensure_image(usb)
            # Neither does an unrelated failure.
            mounters.return_value = self.image_mounter(KeyError("ApImg4Ticket"))
            with self.assertRaisesRegex(KeyError, "ApImg4Ticket"):
                await bridge.ensure_image(usb)
            fetch.assert_not_called()

            mounters.return_value = self.image_mounter(unlisted)
            await bridge.ensure_image(usb)
            opened.assert_called_once_with(serial=self.PHONE, autopair=False, remotepairing_fallback=False)
            service.assert_called_once_with(rsd)
            installer.auto_install_ddi.assert_awaited_once_with("files")
            tunnel.aclose.assert_awaited_once()

            # A saved-address connection already has the tunnel.
            await bridge.ensure_image(rsd)
            opened.assert_called_once()
            self.assertEqual(installer.auto_install_ddi.await_count, 2)

            with self.assertRaisesRegex(RuntimeError, "iOS 27"):
                await bridge.ensure_image(SimpleNamespace(udid=self.PHONE, product_version="26.4"))
            rsd.udid = "another-phone"
            with self.assertRaisesRegex(RuntimeError, "does not match"):
                await bridge.ensure_image(usb)
            self.assertEqual(tunnel.aclose.await_count, 2)
            self.assertEqual(installer.auto_install_ddi.await_count, 2)

            # The pinned library would wait forever for an iPhone that never answers.
            rsd.udid = self.PHONE
            installer.auto_install_ddi = lambda _files: asyncio.sleep(3600)
            with patch.object(bridge_module, "IMAGE_INSTALL_TIMEOUT", 0.05), self.assertRaisesRegex(RuntimeError, "did not finish installing"):
                await bridge.ensure_image(usb)
            self.assertEqual(tunnel.aclose.await_count, 3)
            self.assertIsNone(bridge.transport_error)

    async def test_silent_developer_services_end_with_a_reason_and_close_the_route(self):
        service = SimpleNamespace(close=AsyncMock())
        bridge = bridge_module.Bridge()
        bridge.route.open = AsyncMock(return_value=service)
        class Tunnel:
            def __init__(self, **_kwargs):
                pass
            async def __aenter__(self):
                await asyncio.sleep(3600)
            async def __aexit__(self, *_args):
                pass
        params = {"connection": "wifi", "tailscale": self.TAILSCALE, "udid": self.PHONE, "latitude": 1, "longitude": 2}
        with patch.object(bridge_module.userspace_tunnel, "UserspaceRsdTunnel", Tunnel), patch.object(bridge_module, "TUNNEL_TIMEOUT", 0.05):
            with self.assertRaisesRegex(ConnectionError, "answered at 100.64.0.2, but its developer services did not.*Stay invisible on LAN and VPN bypass prevention"):
                await bridge.dispatch("set", params)
        service.close.assert_awaited_once()
        self.assertIsNone(bridge.session)
        self.assertIsNone(bridge.transport_error)

    async def test_unreachable_tailscale_falls_back_to_local_wifi_then_names_the_tailscale_problem(self):
        bridge = bridge_module.Bridge()
        bridge.route.open = AsyncMock(side_effect=ConnectionError("did not answer at 100.64.0.2"))
        params = {"connection": "wifi", "tailscale": self.TAILSCALE, "udid": self.PHONE}
        bridge.prepare = AsyncMock(return_value={"ready": True})
        self.assertEqual(await bridge.dispatch("prepare", params), {"ready": True})
        for error in (ConnectionError("not found on Wi-Fi"), TimeoutError()):
            bridge.prepare = AsyncMock(side_effect=error)
            for method in ("prepare", "set"):
                with self.assertRaisesRegex(ConnectionError, "100.64.0.2"):
                    await bridge.dispatch(method, {**params, "latitude": 1, "longitude": 2})

    def test_missing_usbmuxd_names_the_fix_for_each_platform(self):
        class ConnectionFailedToUsbmuxdError(Exception):
            pass
        with patch.object(bridge_module.sys, "platform", "linux"):
            self.assertIn("sudo apt install usbmuxd", bridge_module.explain(ConnectionFailedToUsbmuxdError()))
        with patch.object(bridge_module.sys, "platform", "win32"):
            self.assertIn("install Apple Devices or iTunes", bridge_module.explain(ConnectionFailedToUsbmuxdError()))


if __name__ == "__main__":
    unittest.main()

// Browser preview never connects to or changes a phone.
export function createPreviewBridge() {
  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  };
  const state = {
    loaded: true,
    savedRoutes: [],
    devices: [],
    runtime: {
      ios: { available: false, message: 'Open the desktop app to check the iPhone runtime.' },
      android: { available: false, message: 'Open the desktop app to check Android tools.' },
    },
    session: null,
    savedPlaces: read('wraith.preview.places', []),
    recentPlaces: [],
    preferences: {
      restoreOnQuit: true,
      autoResume: true,
      geocoderUrl: 'https://photon.komoot.io/api/',
      onboardingComplete: false,
      hostPlatform: null,
      phonePlatform: null,
      theme: 'system',
      drift: 'subtle',
      notifications: { enabled: true, arrived: true, attention: true, autoPaused: true, reconnected: true },
      routeMode: 'drive',
      realisticMotion: true,
      rushHour: true,
      routeSpeeds: { drive: 70, bike: 14, walk: 3.2, fly: 520 }, gateMinutes: 45, wanderRadius: 300, travelGuardrails: true,
      dismissedWifiPrompts: [],
      tailscale: null,
      androidTailscale: null,
      ...read('wraith.preview.preferences', {}),
    },
    busy: false,
  };
  const listeners = new Set();
  const publish = () => { for (const fn of listeners) fn(structuredClone(state)); return structuredClone(state); };
  const desktopOnly = async () => { throw new Error('Open Wraith on your desktop to connect and control a phone. This browser preview cannot change a device.'); };
  return {
    getState: async () => structuredClone(state),
    scanDevices: async () => structuredClone(state),
    switchToWifi: desktopOnly,
    setConnection: desktopOnly,
    checkWifiSetup: desktopOnly,
    connectWifi: desktopOnly,
    setTailscaleAddress: desktopOnly,
    prepareDevice: desktopOnly,
    applyLocation: desktopOnly,
    stopLocation: desktopOnly,
    getRoute: async () => null,
    planRoute: desktopOnly,
    findParking: desktopOnly,
    continueUnfinished: desktopOnly,
    discardUnfinished: desktopOnly,
    findFlights: desktopOnly,
    startRoute: desktopOnly,
    scheduleRoute: desktopOnly,
    cancelSchedule: desktopOnly,
    pauseRoute: desktopOnly,
    resumeRoute: desktopOnly,
    startWander: desktopOnly,
    updateRouteOptions: desktopOnly,
    saveRoute: desktopOnly,
    loadSavedRoute: desktopOnly,
    renameSavedRoute: desktopOnly,
    deleteSavedRoute: desktopOnly,
    importGpx: desktopOnly,
    exportGpx: desktopOnly,
    installRuntime: desktopOnly,
    namePlace: async () => null,
    setGeoapifyKey: desktopOnly,
    removeGeoapifyKey: desktopOnly,
    searchPlaces: async () => { throw new Error('Place search is available in the desktop app. In this preview, click the map or enter coordinates to choose a place.'); },
    savePlace: async (place) => {
      const saved = { ...place, id: place.id || crypto.randomUUID() };
      state.savedPlaces = [saved, ...state.savedPlaces.filter((p) => p.id !== saved.id)];
      localStorage.setItem('wraith.preview.places', JSON.stringify(state.savedPlaces));
      return publish();
    },
    deletePlace: async (id) => {
      state.savedPlaces = state.savedPlaces.filter((p) => p.id !== id);
      localStorage.setItem('wraith.preview.places', JSON.stringify(state.savedPlaces));
      return publish();
    },
    updatePreferences: async ({ dismissWifiPrompt, ...preferences }) => {
      const { notifications, routeSpeeds, dismissedWifiPrompts } = state.preferences;
      state.preferences = { ...state.preferences, ...preferences,
        notifications: { ...notifications, ...preferences.notifications }, routeSpeeds: { ...routeSpeeds, ...preferences.routeSpeeds },
        dismissedWifiPrompts: dismissWifiPrompt ? [...new Set([...dismissedWifiPrompts, dismissWifiPrompt])] : dismissedWifiPrompts };
      localStorage.setItem('wraith.preview.preferences', JSON.stringify(state.preferences));
      return publish();
    },
    onState: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

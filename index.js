"use strict";

const API_HOST = "smartdevicemanagement.googleapis.com";
const API_BASE = "/v1";
const REQUEST_TIMEOUT = 15000;

const MODES = ["OFF", "HEAT", "COOL", "HEATCOOL", "ECO"];
const COOLING_MODES = ["COOL", "HEATCOOL"];
const CLIMATE_CLASSES = ["thermostat", "air_conditioner"];

function isClimateClass(sdmType) {
  return CLIMATE_CLASSES.includes(sdmType);
}

// The SDM ThermostatMode trait reports the device's own capabilities in
// availableModes. Only a thermostat that actually lists COOL / HEATCOOL is
// reversible; heat-only devices stay "thermostat". When the list is absent,
// the device's reported current mode is the only per-device evidence we have.
function supportsCooling(traits) {
  const mode = traits && traits["sdm.devices.traits.ThermostatMode"];
  if (!mode) return false;
  const modeName = String(mode.mode || "").toUpperCase();
  if (Array.isArray(mode.availableModes) && mode.availableModes.length > 0) {
    return mode.availableModes.some((m) => COOLING_MODES.includes(String(m).toUpperCase()));
  }
  return COOLING_MODES.includes(modeName);
}

function devicesPath(config) {
  return "/enterprises/" + encodeURIComponent(config.projectId) + "/devices";
}

function commandPath(config, sdmDeviceId) {
  return (
    devicesPath(config) +
    "/" +
    encodeURIComponent(sdmDeviceId) +
    ":executeCommand"
  );
}

let pollTimer = null;
let pollInFlight = false;
const knownDevices = new Map();
let firstPoll = true;
let savedApi = null;
let log = null;

async function sdmRequest(method, path, token, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const res = await fetch("https://" + API_HOST + API_BASE + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.text();
    if (res.ok) {
      try {
        return data ? JSON.parse(data) : null;
      } catch (e) {
        throw new Error("Invalid JSON response");
      }
    }
    let msg = "HTTP " + res.status;
    try {
      const j = JSON.parse(data);
      if (j.error && j.error.message) msg = j.error.message;
    } catch (_) {}
    if (res.status === 401 || res.status === 403) {
      throw new Error("AuthError: " + msg);
    } else if (res.status === 429) {
      throw new Error("RateLimit: " + msg);
    } else {
      throw new Error(msg);
    }
  } catch (err) {
    if (err && err.name === "AbortError") throw new Error("Request timeout");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function makeDeviceId(rawId) {
  return "nest-" + rawId.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
}

const DEVICE_INFO = {
  "SDM.DEVICES.TYPES.THERMOSTAT": {
    class: "thermostat",
    caps: ["temperature", "target_temp", "heating_state", "heating_mode", "humidity"],
  },
  "SDM.DEVICES.TYPES.CAMERA": {
    class: "camera",
    caps: ["motion", "doorbell", "person"],
  },
  "SDM.DEVICES.TYPES.DOORBELL": {
    class: "camera",
    caps: ["motion", "doorbell", "person"],
  },
};
const DEFAULT_DEVICE_INFO = {
  class: "sensor",
  caps: ["temperature", "humidity", "motion"],
};

function deviceInfo(sdmType) {
  return DEVICE_INFO[String(sdmType).toUpperCase()] || DEFAULT_DEVICE_INFO;
}

// Base type stays in DEVICE_INFO; the runtime class comes from the device's
// reported modes. A reversible thermostat is exposed as an air conditioner.
function deviceClass(device) {
  const baseClass = deviceInfo(device.type).class;
  if (baseClass === "thermostat" && supportsCooling(device.traits)) {
    return "air_conditioner";
  }
  return baseClass;
}

function getDeviceName(device, sdmType) {
  const room = device.parentRelations && device.parentRelations[0];
  const roomName = room ? room.displayName : null;
  const typeLabel = String(sdmType).replace(/_/g, " ");
  const label = typeLabel.charAt(0).toUpperCase() + typeLabel.slice(1);
  return roomName ? roomName + " " + label : "Nest " + label;
}

// Declarative UI descriptor — rendered generically by the mobile app.
// Surfaces the five climate modes (incl. Heat & Cool / Eco) which the
// built-in hero can't reach. Range setpoints appear only in range mode.
function buildDescriptor(state, sdmType) {
  const rows = [
    {
      type: "segment",
      key: "heating_mode",
      label: "Mode",
      options: MODES.map((m, i) => ({
        value: i,
        label: m === "HEATCOOL" ? "Heat & Cool" : m.charAt(0) + m.slice(1).toLowerCase(),
      })),
    },
    {
      type: "stepper",
      key: "target_temp",
      label: "Target temperature",
      min: 10,
      max: 32,
      step: 0.5,
      unit: "celsius",
    },
    { type: "value", key: "temperature", label: "Temperature", unit: "celsius" },
    { type: "value", key: "humidity", label: "Humidity", format: "percent" },
  ];
  if (state.heating_mode === 3) {
    rows.push(
      { type: "value", key: "target_temp_low", label: "Heat to", unit: "celsius" },
      { type: "value", key: "target_temp_high", label: "Cool to", unit: "celsius" },
    );
  }
  const title = sdmType === "air_conditioner" ? "Air conditioner" : "Thermostat";
  return { sections: [{ title, rows }] };
}

function extractDeviceState(sdmType, traits) {
  const state = {};

  if (isClimateClass(sdmType) || sdmType === "sensor") {
    const temp = traits["sdm.devices.traits.Temperature"];
    if (temp && temp.tempCelsius !== undefined) state.temperature = temp.tempCelsius;
    const hum = traits["sdm.devices.traits.Humidity"];
    if (hum && hum.percentHumidity !== undefined) state.humidity = hum.percentHumidity;
  }

  if (isClimateClass(sdmType)) {
    const setpoint = traits["sdm.devices.traits.ThermostatTemperatureSetpoint"];
    if (setpoint) {
      if (setpoint.targetCelsius !== undefined) state.target_temp = setpoint.targetCelsius;
      if (setpoint.targetLowCelsius !== undefined) state.target_temp_low = setpoint.targetLowCelsius;
      if (setpoint.targetHighCelsius !== undefined) state.target_temp_high = setpoint.targetHighCelsius;
    }

    const mode = traits["sdm.devices.traits.ThermostatMode"];
    if (mode && mode.mode !== undefined) {
      const modeNum = MODES.indexOf(mode.mode);
      state.heating_mode = modeNum >= 0 ? modeNum : 0;
    } else {
      state.heating_mode = 0;
    }

    // One expression over the mode: heat/cool compare against the single
    // setpoint, heat&cool compares against both range bounds.
    const t = state.temperature;
    const set = state.target_temp;
    const low = state.target_temp_low;
    const high = state.target_temp_high;
    state.heating_state =
      t !== undefined &&
      ((state.heating_mode === 1 && set !== undefined && t < set) ||
        (state.heating_mode === 2 && set !== undefined && t > set) ||
        (state.heating_mode === 3 &&
          low !== undefined &&
          high !== undefined &&
          (t < low || t > high)))
        ? 1
        : 0;
  }

  if (sdmType === "camera") {
    const motion = traits["sdm.devices.traits.CameraMotion"];
    state.motion = !!(motion && motion.event);

    const person = traits["sdm.devices.traits.CameraPerson"];
    state.person = !!(person && person.event);

    const doorbell = traits["sdm.devices.traits.DoorbellChime"];
    state.doorbell = !!(doorbell && doorbell.event);
  }

  if (sdmType === "sensor") {
    const motion = traits["sdm.devices.traits.CameraMotion"];
    state.motion = !!(motion && motion.event);
  }

  return state;
}

async function pollDevices(config, api) {
  try {
    const result = await sdmRequest("GET", devicesPath(config), config.accessToken);
    const devices = result.devices || [];
    const seen = new Set();

    if (devices.length === 0) {
      log("warn", "No Google Nest devices found");
      return;
    }

    for (const device of devices) {
      const info = deviceInfo(device.type);
      const sdmType = deviceClass(device);
      const sdmDeviceId = device.name.split("/").pop();
      const did = makeDeviceId(sdmDeviceId);
      seen.add(did);
      const state = extractDeviceState(sdmType, device.traits);
      const capabilities = info.caps;
      const name = getDeviceName(device, sdmType);
      const metadata = isClimateClass(sdmType)
        ? { ui: buildDescriptor(state, sdmType) }
        : undefined;

      if (firstPoll) {
        api.registerDevice({ id: did, name, type: sdmType, capabilities, state, metadata });
        log(
          "info",
          "Registered Nest device: " + name + " (" + device.type + " -> " + sdmType + ")",
        );
        knownDevices.set(did, {
          sdmDeviceId,
          sdmType,
          lastMode: state.heating_mode,
        });
      } else if (knownDevices.has(did)) {
        const known = knownDevices.get(did);
        const rangeMode = isClimateClass(sdmType) && state.heating_mode === 3;
        const prevRange = isClimateClass(known.sdmType) && known.lastMode === 3;
        known.lastMode = state.heating_mode;
        if (known.sdmType !== sdmType || rangeMode !== prevRange) {
          // Class can change when the device starts reporting COOL support,
          // and range rows appear/disappear on a mode change.
          known.sdmType = sdmType;
          api.registerDevice({ id: did, name, type: sdmType, capabilities, state, metadata });
        } else {
          api.updateDeviceState(did, state);
        }
      }
    }

    // Drop devices the account no longer reports so commands don't target
    // stale resource names.
    const staleIds = [...knownDevices.keys()].filter((did) => !seen.has(did));
    for (const did of staleIds) knownDevices.delete(did);

    firstPoll = false;
  } catch (err) {
    if (err.message.startsWith("AuthError")) {
      log("error", "Google Nest auth failed: " + err.message + ". Renew your access token.");
    } else if (err.message.startsWith("RateLimit")) {
      log("warn", "Google Nest rate limited, will retry next poll");
    } else {
      log("error", "Google Nest poll error: " + err.message);
    }
  }
}

async function handleCommand(config, api, deviceId, key, value) {
  const dev = knownDevices.get(deviceId);
  if (!dev) {
    log("warn", "Unknown device: " + deviceId);
    return;
  }

  try {
    if (isClimateClass(dev.sdmType)) {
      if (key === "target_temp") {
        let command, params;
        if (dev.lastMode === 2) {
          command =
            "sdm.devices.commands.ThermostatTemperatureSetpoint.SetCool";
          params = { coolCelsius: value };
        } else if (dev.lastMode === 3) {
          command =
            "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange";
          params = { heatCelsius: value, coolCelsius: value + 4 };
        } else {
          command =
            "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat";
          params = { heatCelsius: value };
        }
        await sdmRequest(
          "POST",
          commandPath(config, dev.sdmDeviceId),
          config.accessToken,
          { command, params },
        );
        api.updateDeviceState(deviceId, { target_temp: value });

        if (
          command ===
          "sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange"
        ) {
          api.updateDeviceState(deviceId, {
            target_temp_low: value,
            target_temp_high: value + 4,
          });
        }
      } else if (key === "heating_mode") {
        const modeName = MODES[value] || "OFF";
        await sdmRequest(
          "POST",
          commandPath(config, dev.sdmDeviceId),
          config.accessToken,
          { command: "sdm.devices.commands.ThermostatMode.SetMode", params: { mode: modeName } },
        );
        dev.lastMode = value;
        api.updateDeviceState(deviceId, { heating_mode: value });
      }
    }
  } catch (err) {
    log("error", "Command failed for " + deviceId + ": " + err.message);
  }
}

// Connection test surfaced by the app's "Test connection" button
// (`doimus.test_action`). Confirms the token + project reach the SDM API, and
// reports expiry explicitly — the manual token lasts about an hour.
async function testConfig(config) {
  if (!config.accessToken || !config.projectId) {
    return { ok: false, message: "Set the access token and project ID first." };
  }
  try {
    const result = await sdmRequest("GET", devicesPath(config), config.accessToken);
    const count = (result && result.devices ? result.devices : []).length;
    return { ok: true, message: `Connected to the SDM API — ${count} device(s).` };
  } catch (err) {
    if (err.message.startsWith("AuthError")) {
      return {
        ok: false,
        message:
          "Access token expired or invalid. Generate a new one in the Google Cloud / Device Access console (it lasts about an hour).",
      };
    }
    return { ok: false, message: `SDM API error: ${err.message}` };
  }
}

module.exports = {
  start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[GoogleNest] ${msg}`);

    api.onAction(async (action) => {
      if (action === "testConfig") return testConfig(config);
      throw new Error(`unknown action: ${action}`);
    });

    const accessToken = config.accessToken;
    const projectId = config.projectId;

    if (!accessToken || !projectId) {
      log("error", "Google Nest plugin requires accessToken and projectId");
      return;
    }

    const pollMs = (config.pollInterval || 30) * 1000;

    log("info", "Initializing Google Nest SDM plugin (project: " + projectId + ")");

    firstPoll = true;

    pollDevices(config, api).catch((e) => {
      log("error", "Initial poll failed: " + e.message);
    });

    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await pollDevices(config, api).catch((e) => {
          log("error", "Poll error: " + e.message);
        });
      } finally {
        pollInFlight = false;
      }
    }, pollMs);
    pollTimer.unref();

    api.onCommand((deviceId, key, value) => {
      handleCommand(config, api, deviceId, key, value).catch((e) => {
        log("error", "Command error: " + e.message);
      });
    });
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    knownDevices.clear();
    firstPoll = true;
  },
};

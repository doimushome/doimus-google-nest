"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const plugin = require("../index.js");

const MODE_TRAIT = "sdm.devices.traits.ThermostatMode";
const SETPOINT_TRAIT = "sdm.devices.traits.ThermostatTemperatureSetpoint";

function config(pollInterval = 0.02) {
  return {
    accessToken: "token",
    projectId: "project",
    pollInterval, // short by default, fast enough to observe a later poll
  };
}

function apiMock() {
  return {
    registrations: [],
    updates: [],
    logs: [],
    action: null,
    command: null,
    log(level, msg) {
      this.logs.push([level, msg]);
    },
    onAction(fn) {
      this.action = fn;
    },
    onCommand(fn) {
      this.command = fn;
    },
    registerDevice(device) {
      this.registrations.push(device);
    },
    updateDeviceState(id, state) {
      this.updates.push({ id, state });
    },
  };
}

function response(data) {
  return { ok: true, status: 200, text: async () => JSON.stringify(data) };
}

function mockFetch(devices) {
  const requests = [];
  global.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url, method: options.method, body });
    return response(options.method === "POST" ? {} : { devices });
  };
  return requests;
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for " + label);
}

function thermostat() {
  return {
    name: "enterprises/project/devices/thermo-1",
    type: "sdm.devices.types.THERMOSTAT",
    parentRelations: [{ displayName: "Living Room" }],
    traits: {
      "sdm.devices.traits.Temperature": { tempCelsius: 21 },
      "sdm.devices.traits.Humidity": { percentHumidity: 40 },
      [SETPOINT_TRAIT]: { targetCelsius: 22 },
      [MODE_TRAIT]: { mode: "HEAT", availableModes: ["HEAT", "OFF"] },
    },
  };
}

function setModes(device, availableModes, mode) {
  device.traits[MODE_TRAIT] = { mode, availableModes };
  return device;
}

let originalFetch;

test.beforeEach(() => {
  originalFetch = global.fetch;
});

test.afterEach(() => {
  plugin.stop();
  global.fetch = originalFetch;
});

test("heat-only thermostat stays a thermostat", async () => {
  const api = apiMock();
  mockFetch([thermostat()]);
  plugin.start(config(), api);

  const reg = await waitFor(() => api.registrations[0], "thermostat registration");
  assert.equal(reg.type, "thermostat");
  assert.equal(reg.name, "Living Room Thermostat");
  assert.deepEqual(reg.capabilities, [
    "temperature",
    "target_temp",
    "heating_state",
    "heating_mode",
    "humidity",
  ]);
  assert.equal(reg.metadata.ui.sections[0].title, "Thermostat");
  assert.equal(reg.state.heating_mode, 1);
});

test("reversible thermostat registers as air_conditioner", async () => {
  const api = apiMock();
  const device = setModes(
    thermostat(),
    ["HEAT", "COOL", "HEATCOOL", "OFF"],
    "COOL",
  );
  mockFetch([device]);
  plugin.start(config(), api);

  const reg = await waitFor(() => api.registrations[0], "AC registration");
  assert.equal(reg.type, "air_conditioner");
  assert.equal(reg.name, "Living Room Air conditioner");
  assert.equal(reg.metadata.ui.sections[0].title, "Air conditioner");
  assert.equal(reg.state.heating_mode, 2);
  assert.equal(
    reg.metadata.ui.sections[0].rows.find((row) => row.key === "heating_mode").options.length,
    5,
  );
});

test("HEATCOOL-only support is enough to classify as air_conditioner", async () => {
  const api = apiMock();
  mockFetch([setModes(thermostat(), ["HEAT", "HEATCOOL", "OFF"], "HEAT")]);
  plugin.start(config(), api);

  const reg = await waitFor(() => api.registrations[0], "AC registration");
  assert.equal(reg.type, "air_conditioner");
});

test("current COOL mode is used when availableModes is absent", async () => {
  const api = apiMock();
  const device = thermostat();
  delete device.traits[MODE_TRAIT].availableModes;
  device.traits[MODE_TRAIT].mode = "COOL";
  mockFetch([device]);
  plugin.start(config(), api);

  const reg = await waitFor(() => api.registrations[0], "AC registration");
  assert.equal(reg.type, "air_conditioner");
});

test("no per-device cooling evidence stays a thermostat", async () => {
  const api = apiMock();
  const device = thermostat();
  delete device.traits[MODE_TRAIT].availableModes;
  mockFetch([device]);
  plugin.start(config(), api);

  const reg = await waitFor(() => api.registrations[0], "thermostat registration");
  assert.equal(reg.type, "thermostat");
});

test("camera devices are unaffected", async () => {
  const api = apiMock();
  mockFetch([
    {
      name: "enterprises/project/devices/cam-1",
      type: "sdm.devices.types.CAMERA",
      parentRelations: [{ displayName: "Hall" }],
      traits: { "sdm.devices.traits.CameraMotion": { event: {} } },
    },
  ]);
  plugin.start(config(), api);

  const reg = await waitFor(() => api.registrations[0], "camera registration");
  assert.equal(reg.type, "camera");
  assert.equal(reg.name, "Hall Camera");
  assert.equal(reg.metadata, undefined);
});

test("a newly reported cooling mode re-registers the device as air_conditioner", async () => {
  const api = apiMock();
  const device = thermostat();
  mockFetch([device]);
  plugin.start(config(), api);

  const first = await waitFor(() => api.registrations[0], "first registration");
  assert.equal(first.type, "thermostat");
  await waitFor(() => api.updates.length > 0, "a poll after registration");

  setModes(device, ["HEAT", "COOL", "OFF"], "COOL");
  const second = await waitFor(() => api.registrations[1], "re-registration");
  assert.equal(second.id, first.id);
  assert.equal(second.type, "air_conditioner");
  assert.equal(second.name, "Living Room Air conditioner");
  assert.equal(second.metadata.ui.sections[0].title, "Air conditioner");
});

test("range mode toggles the descriptor rows on an air conditioner", async () => {
  const api = apiMock();
  const device = setModes(
    thermostat(),
    ["HEAT", "COOL", "HEATCOOL", "OFF"],
    "COOL",
  );
  mockFetch([device]);
  plugin.start(config(), api);

  const first = await waitFor(() => api.registrations[0], "first registration");
  const firstKeys = first.metadata.ui.sections[0].rows.map((row) => row.key);
  assert.ok(!firstKeys.includes("target_temp_low"));
  await waitFor(() => api.updates.length > 0, "a poll after registration");

  device.traits[MODE_TRAIT].mode = "HEATCOOL";
  device.traits[SETPOINT_TRAIT] = {
    targetCelsius: 22,
    targetLowCelsius: 20,
    targetHighCelsius: 24,
  };
  const second = await waitFor(() => api.registrations[1], "re-registration");
  const rows = second.metadata.ui.sections[0].rows;
  assert.equal(second.type, "air_conditioner");
  assert.equal(second.metadata.ui.sections[0].title, "Air conditioner");
  assert.ok(rows.some((row) => row.key === "target_temp_low"));
  assert.ok(rows.some((row) => row.key === "target_temp_high"));
});

test("air conditioner commands reach the SDM thermostat commands", async () => {
  const api = apiMock();
  const device = setModes(
    thermostat(),
    ["HEAT", "COOL", "HEATCOOL", "OFF"],
    "COOL",
  );
  const requests = mockFetch([device]);
  plugin.start(config(10000), api); // no background poll between the two commands

  const reg = await waitFor(() => api.registrations[0], "AC registration");
  api.command(reg.id, "heating_mode", 1);
  await waitFor(
    () =>
      requests.find((r) => r.body?.command === "sdm.devices.commands.ThermostatMode.SetMode"),
    "mode command",
  );
  assert.deepEqual(requests.find((r) => r.body?.command?.endsWith(".SetMode")).body.params, {
    mode: "HEAT",
  });
  await waitFor(
    () => api.updates.find((u) => u.state.heating_mode === 1),
    "mode state update",
  );

  api.command(reg.id, "target_temp", 23);
  await waitFor(
    () =>
      requests.find(
        (r) => r.body?.command === "sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat",
      ),
    "setpoint command",
  );
  assert.deepEqual(
    requests
      .find((r) => r.body?.command?.endsWith("ThermostatTemperatureSetpoint.SetHeat"))
      .body.params,
    { heatCelsius: 23 },
  );
});

"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const ZoneAccessory = require('../accessories/zoneAccessory');
const pluginInit = require('../index.js');

// Any unknown Service/Characteristic member resolves to a stable named token.
const tokens = (prefix) => new Proxy({}, {
    get: (cache, key) => cache[key] ??= new Proxy({ id: `${prefix}.${String(key)}` }, {
        get: (target, prop) => prop in target ? target[prop] : `${target.id}.${String(prop)}`
    })
});
const Service = tokens('Service');
const Characteristic = tokens('Characteristic');
const UUIDGen = {
    generate: (s) => crypto.createHash('md5').update(s).digest('hex')
        .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
};

class MockCharacteristic {
    constructor() { this.value = undefined; this.handlers = {}; }
    on(event, fn) { this.handlers[event] = fn; return this; }
    setValue(v) { this.value = v; return this; }
}
class MockService {
    constructor(type, name) { this.type = type; this.name = name; this.chars = new Map(); }
    getCharacteristic(c) {
        if (!this.chars.has(c)) this.chars.set(c, new MockCharacteristic());
        return this.chars.get(c);
    }
    setCharacteristic(c, v) { this.getCharacteristic(c).value = v; return this; }
    updateCharacteristic(c, v) { return this.setCharacteristic(c, v); }
}
class MockPlatformAccessory {
    constructor(displayName, UUID) {
        this.displayName = displayName;
        this.UUID = UUID;
        this.services = [new MockService(Service.AccessoryInformation)];
    }
    getService(type) { return this.services.find(s => s.type === type); }
    addService(type, name) { const s = new MockService(type, name); this.services.push(s); return s; }
    removeService(s) { this.services.splice(this.services.indexOf(s), 1); }
}

let Platform;
pluginInit({
    hap: { Service, Characteristic, uuid: UUIDGen, Accessory: {} },
    registerPlatform: (_plugin, _platform, cls) => { Platform = cls; }
});

const log = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {} });

function makeApi() {
    return {
        registered: [], unregistered: [], updated: [],
        on() {},
        platformAccessory: MockPlatformAccessory,
        registerPlatformAccessories(_a, _b, list) { this.registered.push(...list); },
        unregisterPlatformAccessories(_a, _b, list) { this.unregistered.push(...list); },
        updatePlatformAccessories(list) { this.updated.push(...list); }
    };
}

const zones = () => [
    { name: 'Kitchen Back Door', zoneNumber: 5, partition: 1, sensorType: 'door', bypassEnabled: true },
    { name: 'Hall Motion', zoneNumber: 6, partition: 1, sensorType: 'motion', bypassEnabled: true },
    { name: 'Garage Tilt', zoneNumber: 7, partition: 1, sensorType: 'tilt', bypassEnabled: true },
    { name: 'Basement Leak', zoneNumber: 8, partition: 1, sensorType: 'leak', bypassEnabled: true },
    { name: 'Upstairs Smoke', zoneNumber: 9, partition: 1, sensorType: 'smoke', bypassEnabled: true },
    { name: 'Office Window', zoneNumber: 10, partition: 1, sensorType: 'window', bypassEnabled: false }
];

// Simulates a Homebridge launch, optionally restoring accessories from a previous run's cache.
function launch(bypass, cache = []) {
    const api = makeApi();
    const config = { host: '127.0.0.1', zones: zones(), ...(bypass ? { bypass: [bypass] } : {}) };
    const platform = new Platform(log, config, api);
    cache.forEach(a => platform.configureAccessory(a));
    platform.refreshZoneAccessories();
    platform.refreshCustomAccessories();
    platform.removeOrphanAccessory();
    return { platform, api, accessories: platform.accessories };
}

const byName = (accessories, name) => accessories.find(a => a.displayName === name);
const sensorUuid = (type, zone) => UUIDGen.generate(`envisalink.${type}.1.${zone}`);
const bypassUuid = (zone) => UUIDGen.generate(`envisalink.bypass.1.${zone}`);

test('omitted presentation keeps combined accessories', () => {
    const { accessories } = launch({ enabledbyPass: false });
    assert.equal(accessories.length, 6);
    const door = byName(accessories, 'Kitchen Back Door');
    assert.equal(door.UUID, sensorUuid('door', 5));
    assert.ok(door.getService(Service.ContactSensor));
    assert.equal(door.getService(Service.Switch).name, 'Kitchen Back Door bypass');
    assert.equal(byName(accessories, 'Office Window').getService(Service.Switch), undefined);
    assert.equal(byName(accessories, 'Upstairs Smoke').getService(Service.Switch), undefined);
});

test('smoke and CO accessories are left untouched in every presentation, as before', () => {
    for (const zoneBypassPresentation of [undefined, 'combined', 'separate', 'disabled']) {
        const cached = new MockPlatformAccessory('Upstairs Smoke', sensorUuid('smoke', 9));
        cached.addService(Service.SmokeSensor, 'Upstairs Smoke');
        const stray = cached.addService(Service.Switch, 'unrelated');
        const { accessories, api } = launch({ zoneBypassPresentation }, [cached]);
        assert.equal(byName(accessories, 'Upstairs Smoke').getService(Service.Switch), stray);
        assert.ok(!api.updated.includes(cached));
        assert.ok(!accessories.some(a => a.UUID === bypassUuid(9)));
    }
});

test('separate presentation registers independent sensor and bypass accessories', () => {
    const { accessories } = launch({ zoneBypassPresentation: 'separate' });
    const expected = { 5: ['door', Service.ContactSensor], 6: ['motion', Service.MotionSensor],
        7: ['tilt', Service.OccupancySensor], 8: ['leak', Service.LeakSensor] };
    for (const [zone, [type, sensorService]] of Object.entries(expected)) {
        const sensor = accessories.find(a => a.UUID === sensorUuid(type, zone));
        assert.ok(sensor.getService(sensorService));
        assert.equal(sensor.getService(Service.Switch), undefined);
        const bypass = accessories.find(a => a.UUID === bypassUuid(zone));
        assert.equal(bypass.displayName, `${sensor.displayName} Bypass`);
        assert.ok(bypass.getService(Service.Switch));
        assert.equal(bypass.getService(sensorService), undefined);
    }
    // Smoke zones and zones without bypassEnabled stay sensor-only.
    assert.equal(accessories.length, 10);
});

test('global bypass switch takes precedence over separate presentation', () => {
    const { accessories } = launch({ enabledbyPass: true, zoneBypassPresentation: 'separate' });
    assert.ok(byName(accessories, 'Zone Bypass'));
    assert.equal(accessories.filter(a => a.displayName.endsWith(' Bypass')).length, 1);
    assert.equal(byName(accessories, 'Kitchen Back Door').getService(Service.Switch), undefined);
});

test('disabled presentation hides individual and global bypass switches', () => {
    for (const enabledbyPass of [false, true]) {
        const { accessories } = launch({ enabledbyPass, zoneBypassPresentation: 'disabled' });
        assert.equal(accessories.length, 6);
        assert.ok(accessories.every(a => !a.getService(Service.Switch)));
    }
});

test('unknown presentation falls back to combined', () => {
    const { accessories } = launch({ zoneBypassPresentation: 'bogus' });
    assert.ok(byName(accessories, 'Kitchen Back Door').getService(Service.Switch));
});

test('migrating between presentations preserves sensor accessories and cleans up switches', () => {
    const combined = launch({}).accessories;
    const sensorObjects = new Map(combined.map(a => [a.UUID, a]));

    const toSeparate = launch({ zoneBypassPresentation: 'separate' }, [...combined]);
    for (const [uuid, accessory] of sensorObjects) {
        assert.equal(toSeparate.accessories.find(a => a.UUID === uuid), accessory);
        assert.equal(accessory.getService(Service.Switch), undefined);
    }
    assert.equal(toSeparate.api.unregistered.length, 0);
    assert.ok(toSeparate.api.updated.includes(sensorObjects.get(sensorUuid('door', 5))));
    assert.equal(toSeparate.api.registered.length, 4);

    // Restart in separate mode restores everything from cache without duplicates.
    const restart = launch({ zoneBypassPresentation: 'separate' }, [...toSeparate.accessories]);
    assert.equal(restart.api.registered.length, 0);
    assert.equal(restart.api.unregistered.length, 0);
    assert.equal(restart.accessories.length, 10);

    // Adjacent obsolete bypass accessories must all be removed in one pass.
    const bypassLast = [...restart.accessories].sort((a, b) =>
        a.displayName.endsWith(' Bypass') - b.displayName.endsWith(' Bypass'));
    const toDisabled = launch({ zoneBypassPresentation: 'disabled' }, bypassLast);
    assert.equal(toDisabled.api.unregistered.length, 4);
    assert.equal(toDisabled.accessories.length, 6);
    assert.ok(toDisabled.accessories.every(a => sensorObjects.get(a.UUID) === a));

    const backToCombined = launch({}, [...toDisabled.accessories]);
    assert.ok(byName(backToCombined.accessories, 'Kitchen Back Door').getService(Service.Switch));
    assert.equal(backToCombined.api.registered.length, 0);
});

test('zone open/close events never change bypass state', () => {
    const { platform, accessories } = launch({ zoneBypassPresentation: 'separate' });
    const zone = platform.platformZoneAccessories[platform.platformZoneAccessoryMap['z.5']];
    const bypassSwitch = accessories.find(a => a.UUID === bypassUuid(5)).getService(Service.Switch);
    zone.updateBypassStatus(true);
    for (const mode of ['open', 'close', 'open', 'check', 'close']) platform.zoneUpdate({ zone: 5, mode });
    assert.equal(zone.bypassStatus, true);
    assert.equal(bypassSwitch.getCharacteristic(Characteristic.On).value, true);
    assert.equal(zone.service.getCharacteristic(Characteristic.ContactSensorState).value,
        Characteristic.ContactSensorState.CONTACT_DETECTED);
});

test('presentation changes never send panel commands', () => {
    const { platform } = launch({ zoneBypassPresentation: 'separate' });
    const commands = [];
    for (const zone of platform.platformZoneAccessories) {
        zone.alarm = { sendCommand: (c) => commands.push(c) };
    }
    const cached = [...platform.accessories];
    launch({ zoneBypassPresentation: 'disabled' }, cached);
    launch({}, cached);
    assert.deepEqual(commands, []);
});

test('bypass status updates the separate switch and works with no switch exposed', () => {
    const makeZone = (bypassPresentation) => new ZoneAccessory(log, {
        name: 'Kitchen Back Door', zoneNumber: 5, partition: 1, sensorType: 'door', bypassEnabled: true,
        masterBypass: false, bypassPresentation, serialNumber: 'envisalink.door.1.5',
        bypassSerialNumber: 'envisalink.bypass.1.5'
    }, Service, Characteristic, UUIDGen, {});

    const separate = makeZone('separate');
    separate.setAccessory(new MockPlatformAccessory('Kitchen Back Door', separate.uuid));
    separate.setBypassAccessory(new MockPlatformAccessory(separate.bypassName, separate.bypassUuid));
    separate.updateBypassStatus(true);
    assert.equal(separate.bypassAccessory.getService(Service.Switch).getCharacteristic(Characteristic.On).value, true);

    const disabled = makeZone('disabled');
    disabled.setAccessory(new MockPlatformAccessory('Kitchen Back Door', disabled.uuid));
    disabled.updateBypassStatus(true);
    assert.equal(disabled.bypassStatus, true);
    assert.equal(disabled.accessory.getService(Service.Switch), undefined);
});

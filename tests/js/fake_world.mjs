// In-memory stand-ins for the Script API objects tickTruck touches: a block grid dimension,
// entities that record what the add-on did to them, and a truck whose motion the test sets
// each tick (the engine's physics is not simulated). Shapes follow the typedefs in
// behavior_packs/MonsterTruck_BP/scripts/truck_tick.js.

// Block shapes as a downward engine raycast at the block's middle reports them (bedrock-physics.md, "Block shapes",
// runs 7e8b5905 and b3f3cf4a): top of the block above its own floor; every other block is full height. A function gives the top
// at a point; a block it is undefined at has nothing for the ray to hit there.
const TOPS = {
  "minecraft:oak_slab": 0.5, "minecraft:tuff_slab": 0.5, "minecraft:trapdoor": 0.1825,
  "minecraft:oak_fence": ({ x, z }) => (Math.hypot(x - Math.floor(x) - 0.5, z - Math.floor(z) - 0.5) < 0.18 ? 1 : undefined),
  "minecraft:iron_door": ({ x }) => (x - Math.floor(x) < 0.1825 ? 1 : undefined),
  "minecraft:white_carpet": 0.0625, "minecraft:wooden_pressure_plate": 0.0625, "minecraft:rail": 0.0625,
  "minecraft:oak_stairs": ({ z }) => (z - Math.floor(z) < 0.5 ? 0.5 : 1), "minecraft:snow_layer": 0.125, "minecraft:poppy": 0.6, "minecraft:torch": 0.6, "minecraft:short_grass": 0.7,
};
// Blocks the ray passes through unless asked not to, though the truck rests on a carpet and on deep snow.
const PASSABLE = new Set([
  "white_carpet", "wooden_pressure_plate", "rail", "snow_layer", "poppy", "torch", "short_grass", "scaffolding", "coral_fan",
].map((id) => "minecraft:" + id));
const LIQUIDS = new Set(["water", "flowing_water", "lava", "flowing_lava", "seagrass", "kelp", "bubble_column"].map((id) => "minecraft:" + id));

const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;

export function createFakeDimension({ id = "minecraft:overworld" } = {}) {
  const blocks = new Map();
  const states = new Map();
  const dimension = {
    id,
    entities: [],
    particles: [],
    sounds: [],
    commands: [],
    waterlogged: new Set(), // block types that hold water wherever they stand
    setBlock(x, y, z, typeId, blockStates = {}) {
      blocks.set(key(x, y, z), typeId);
      states.set(key(x, y, z), blockStates);
    },
    typeAt(x, y, z) {
      return blocks.get(key(x, y, z)) ?? "minecraft:air";
    },
    // Fill a horizontal square of blocks at height y centred on (cx, cz).
    fillLayer(y, typeId, cx = 0, cz = 0, radius = 12) {
      for (let x = cx - radius; x <= cx + radius; x++) {
        for (let z = cz - radius; z <= cz + radius; z++) blocks.set(key(x, y, z), typeId);
      }
    },
    getBlock(location) {
      const k = key(location.x, location.y, location.z);
      const typeId = blocks.get(k) ?? "minecraft:air";
      return {
        typeId,
        isAir: typeId === "minecraft:air",
        isWaterlogged: dimension.waterlogged.has(typeId),
        location: { x: Math.floor(location.x), y: Math.floor(location.y), z: Math.floor(location.z) },
        permutation: { getState: (name) => states.get(k)?.[name] },
        setType(type) {
          blocks.set(k, type);
        },
      };
    },
    // Straight down only. As in the engine, a full block's top reads faceLocation.y 0, a ray that starts inside a
    // block reports the face it leaves by, and liquids are never hit.
    getBlockFromRay(from, direction, { includePassableBlocks = true, maxDistance = 64 } = {}) {
      if (direction.x || direction.z || direction.y !== -1) throw new Error("the fake ray only looks down");
      for (let y = Math.floor(from.y); y >= from.y - maxDistance; y--) {
        const block = dimension.getBlock({ x: from.x, y, z: from.z });
        if (block.isAir || LIQUIDS.has(block.typeId) || (PASSABLE.has(block.typeId) && !includePassableBlocks)) continue;
        const shape = TOPS[block.typeId];
        const top = typeof shape === "function" ? shape(from) : shape ?? 1;
        if (top === undefined) continue;
        const inside = from.y - y < top;
        // A face exactly at the end of the ray's reach is missed (runs 6eb2ad56 and 2d0eced3).
        if (from.y - (inside ? y : y + top) > maxDistance - 1e-6) return undefined;
        if (inside) return { block, face: "Down", faceLocation: { x: 0.5, y: 0, z: 0.5 } };
        return { block, face: "Up", faceLocation: { x: 0.5, y: top % 1, z: 0.5 } };
      }
      return undefined;
    },
    getEntities(options = {}) {
      return dimension.entities.filter((entity) => {
        if (options.type && entity.typeId !== options.type) return false;
        if (options.location && options.maxDistance !== undefined) {
          const d = Math.hypot(
            entity.location.x - options.location.x,
            entity.location.y - options.location.y,
            entity.location.z - options.location.z
          );
          if (d > options.maxDistance) return false;
        }
        return true;
      });
    },
    spawnParticle(effectName, location) {
      dimension.particles.push({ effectName, location });
    },
    playSound(soundId, location, options) {
      dimension.sounds.push({ soundId, location, options });
    },
    runCommand(commandString) {
      dimension.commands.push(commandString);
      const match = /^setblock (-?\d+) (-?\d+) (-?\d+) air destroy$/.exec(commandString);
      if (match) blocks.set(key(+match[1], +match[2], +match[3]), "minecraft:air");
    },
  };
  return dimension;
}

let nextId = 1;

export function createFakeEntity({ typeId = "minecraft:zombie", location = { x: 0, y: 0, z: 0 }, id } = {}) {
  const entity = {
    id: id ?? `entity-${nextId++}`,
    typeId,
    isValid: true,
    location: { ...location },
    dimension: { id: "minecraft:overworld" },
    impulses: [],
    damage: [],
    fire: [],
    applyImpulse(vector) {
      entity.impulses.push({ ...vector });
    },
    applyDamage(amount, options) {
      entity.damage.push({ amount, options });
      return true;
    },
    setOnFire(seconds, useEffects) {
      entity.fire.push({ seconds, useEffects });
      return true;
    },
  };
  return entity;
}

export function createFakePlayer({ id, location = { x: 0, y: 0, z: 0 }, isSneaking = false } = {}) {
  const player = createFakeEntity({ typeId: "minecraft:player", location, id });
  const disabled = new Set(); // input permission categories turned off
  const dynamicProperties = new Map();
  Object.assign(player, {
    isSneaking,
    extinguished: 0,
    teleports: [],
    inputPermissions: {
      isPermissionCategoryEnabled: (category) => !disabled.has(category),
      setPermissionCategory(category, isEnabled) {
        if (isEnabled) disabled.delete(category);
        else disabled.add(category);
      },
    },
    getDynamicProperty: (identifier) => dynamicProperties.get(identifier),
    setDynamicProperty(identifier, value) {
      if (value === undefined) dynamicProperties.delete(identifier);
      else dynamicProperties.set(identifier, value);
    },
    extinguishFire() {
      player.extinguished += 1;
      return true;
    },
    teleport(location, options) {
      player.teleports.push({ location, options });
    },
  });
  return player;
}

// Seats follow the rider list: whoever is listed first sits in the Driver Seat. addRider appends at once;
// ejectRider takes effect at the end of the tick (endTick), until when the rider stays listed and cannot
// be added again (BDS run bc1ec0a3). A seated rider is where the truck is (the engine's seat offsets are
// under a block); the truck's later moves do not carry the fake riders along.
export function createFakeTruck({ location = { x: 0.5, y: 61, z: 0.5 }, yaw = 0, isOnGround = true, riders = [] } = {}) {
  const truck = createFakeEntity({ typeId: "blake:monster_truck", location });
  const seated = [...riders];
  for (const rider of seated) if (rider) rider.location = { ...location };
  const leaving = [];
  const dynamicProperties = new Map();
  Object.assign(truck, {
    health: 20, // minecraft:health, the one-row heart gauge
    getDynamicProperty: (identifier) => dynamicProperties.get(identifier),
    setDynamicProperty(identifier, value) {
      if (value === undefined) dynamicProperties.delete(identifier);
      else dynamicProperties.set(identifier, value);
    },
    velocity: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: yaw },
    isOnGround,
    properties: {},
    cleared: 0,
    seated,
    ejections: [],
    getVelocity() {
      return { ...truck.velocity };
    },
    clearVelocity() {
      truck.cleared += 1;
    },
    getRotation() {
      return { ...truck.rotation };
    },
    setRotation(rotation) {
      truck.rotation = { ...rotation };
    },
    setProperty(name, value) {
      truck.properties[name] = value;
    },
    getComponent(componentId) {
      if (componentId === "minecraft:health") {
        return {
          get currentValue() {
            return truck.health;
          },
          setCurrentValue(value) {
            truck.health = value;
            return true;
          },
        };
      }
      if (componentId !== "minecraft:rideable") return undefined;
      return {
        getRiders: () => [...seated],
        addRider(rider) {
          if (seated.includes(rider)) return false;
          seated.push(rider);
          return true;
        },
        ejectRider(rider) {
          truck.ejections.push(rider.id);
          if (seated.includes(rider) && !leaving.includes(rider)) leaving.push(rider);
        },
      };
    },
    // Engine detaches a rider (or the rider sneaks out).
    detach(rider) {
      const i = seated.indexOf(rider);
      if (i >= 0) seated.splice(i, 1);
    },
    // End of the engine tick: the riders ejected this tick leave their seats.
    endTick() {
      for (const rider of leaving.splice(0)) truck.detach(rider);
    },
    // Place the truck where the engine moved it this tick.
    moveTo(location, { velocity, isOnGround } = {}) {
      truck.location = { ...truck.location, ...location };
      if (velocity) truck.velocity = { x: 0, y: 0, z: 0, ...velocity };
      if (isOnGround !== undefined) truck.isOnGround = isOnGround;
    },
  });
  return truck;
}

// Driver input seam double: every driver presses the same keys.
export function fixedInput({ forward = 0, strafe = 0, handbrake = false } = {}) {
  return {
    movement: () => ({ x: strafe, y: forward }),
    handbrake: () => handbrake,
  };
}

// Everything tickTruck needs from outside the truck and dimension, as main.js supplies it.
export function createTickInput({ driverInput = fixedInput(), entities = [] } = {}) {
  return {
    driverInput,
    getEntity: (id) => entities.find((entity) => entity.id === id),
    protectedRiders: new Map(),
  };
}

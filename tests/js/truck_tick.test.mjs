// Behaviour tests for one Monster Truck tick, driven through tickTruck with a fake world.
// Spec outcomes (CONTEXT.md, ADRs) are hard-coded; tuning is imported from its owner module.
import { test } from "node:test";
import assert from "node:assert/strict";

import { AIR_DRAG_RETENTION, createTruckState, tickTruck } from "../../behavior_packs/MonsterTruck_BP/scripts/truck_tick.js";
import { DRIVING, groundRetention } from "../../behavior_packs/MonsterTruck_BP/scripts/driving.js";
import { LIQUID_DRAG_RETENTION, SHORELINE_LIFT } from "../../behavior_packs/MonsterTruck_BP/scripts/amphibious.js";
import { calculateTrampleDamage, HEAVY_RAM_MIN_DAMAGE, HEAVY_RAM_SPEED, MOLTEN_TIRE_TICKS } from "../../behavior_packs/MonsterTruck_BP/scripts/contact.js";
import { PITCH_AXLE_SPAN } from "../../behavior_packs/MonsterTruck_BP/scripts/geometry.js";
import {
  createFakeDimension,
  createFakeEntity,
  createFakePlayer,
  createFakeTruck,
  createTickInput,
  fixedInput,
} from "./fake_world.mjs";

const GROUND_Y = 61; // top of the stone layer at y = 60

function scene({ riders = [], truckAt = { x: 0.5, y: GROUND_Y, z: 0.5 }, isOnGround = true, driverInput } = {}) {
  const dimension = createFakeDimension();
  dimension.fillLayer(GROUND_Y - 1, "minecraft:stone");
  const truck = createFakeTruck({ location: truckAt, isOnGround, riders });
  // The engine's getEntities around the truck returns the truck itself; it must spare itself.
  dimension.entities.push(truck);
  const input = createTickInput({ driverInput, entities: riders });
  const state = createTruckState();
  let tick = 1000; // system.currentTick in a running world, past the 6-tick trample cooldown
  return {
    dimension,
    truck,
    input,
    state,
    get tick() {
      return tick;
    },
    // Advance one tick; `before` places the truck where the engine moved it.
    step(before) {
      tick += 1;
      before?.(tick);
      tickTruck(truck, dimension, state, input, tick);
      truck.endTick();
      return tick;
    },
  };
}

// Drop the truck from `fromY` to the ground: one still tick, then falling ticks, then landing.
function dropFrom(world, fromY, { mid = [] } = {}) {
  world.step(() => world.truck.moveTo({ y: fromY }, { velocity: { y: 0 }, isOnGround: false }));
  let prev = fromY;
  for (const y of [fromY - 0.5, ...mid]) {
    world.step(() => world.truck.moveTo({ y }, { velocity: { y: y - prev }, isOnGround: false }));
    prev = y;
  }
  return world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true }));
}

test("a drop of 3 or more blocks Crush Stomps mobs beneath and spares players", () => {
  const world = scene();
  const zombie = createFakeEntity({ typeId: "minecraft:zombie", location: { x: 2, y: GROUND_Y, z: 0.5 } });
  const bystander = createFakePlayer({ location: { x: 0.5, y: GROUND_Y, z: -2 } });
  world.dimension.entities.push(zombie, bystander);

  dropFrom(world, GROUND_Y + 3);

  assert.equal(zombie.damage.length, 1, "Crush Stomp hits the mob once");
  assert.ok(zombie.damage[0].amount >= 60, "Crush Stomp is lethal to standard hostiles");
  assert.equal(zombie.damage[0].options.cause, "contact");
  assert.equal(zombie.damage[0].options.damagingEntity, world.truck);
  const push = zombie.impulses[0];
  assert.ok(push.x > 0 && push.y > 0, "radial shockwave pushes outward and up");
  assert.equal(bystander.damage.length, 0, "players are never crushed");
  assert.equal(world.truck.damage.length, 0, "the truck never crushes itself");
  assert.ok(world.dimension.sounds.some((s) => s.soundId === "random.explode"));
});

test("drops under 3 blocks land softly without crushing", () => {
  const world = scene();
  const zombie = createFakeEntity({ location: { x: 2, y: GROUND_Y, z: 0.5 } });
  world.dimension.entities.push(zombie);

  dropFrom(world, GROUND_Y + 2.9);

  assert.equal(zombie.damage.length, 0, "auto-step and curb drops must not crush");
  assert.ok(world.dimension.sounds.some((s) => s.soundId === "random.fizz"), "the landing still vents");
});

// A truck leaving a ledge as the engine moves it, measured in run 1dfbe880: height lost by the end of each tick.
const ENGINE_FALL = [0.12, 0.34, 0.68, 1.12, 1.65, 2.28, 3.0, 3.81];

// Let the truck fall `height` blocks from where it stands, accelerating from rest, onto ground below.
function fallFromRest(world, height) {
  const top = world.truck.location.y;
  let prev = top;
  for (const lost of ENGINE_FALL.filter((lost) => lost < height)) {
    world.step(() => world.truck.moveTo({ y: top - lost }, { velocity: { y: top - lost - prev }, isOnGround: false }));
    prev = top - lost;
  }
  world.step(() => world.truck.moveTo({ y: top - height }, { velocity: { y: 0 }, isOnGround: true }));
}

const stomps = (world) => world.dimension.sounds.filter((s) => s.soundId === "random.explode").length;

test("a drop is measured from the ledge, not from where the fall got fast: 3 blocks crush, 2 do not", () => {
  for (const [height, expected] of [[4, 1], [3, 1], [2, 0]]) {
    const world = scene({ truckAt: { x: 0.5, y: GROUND_Y + height, z: 0.5 } });
    world.step();
    fallFromRest(world, height);
    assert.equal(stomps(world), expected, `${height}-block drop`);
  }
});

test("steps down do not add up to a drop, however short the touch between them", () => {
  const world = scene({ truckAt: { x: 0.5, y: GROUND_Y + 8, z: 0.5 } });
  world.step();
  for (let i = 0; i < 4; i++) fallFromRest(world, 1);
  for (let i = 0; i < 2; i++) fallFromRest(world, 2);
  assert.equal(world.truck.location.y, GROUND_Y);
  assert.equal(stomps(world), 0);
});

test("a truck thrown upward drops from the top of its flight", () => {
  const world = scene();
  world.step();
  for (const y of [1.5, 2.6, 3.0]) {
    world.step(() => world.truck.moveTo({ y: GROUND_Y + y }, { velocity: { y: 0.4 }, isOnGround: false }));
  }
  fallFromRest(world, 3);
  assert.equal(stomps(world), 1);
});

test("landing waits for engine ground contact, then vents and raises dust at all four wheels", () => {
  const world = scene();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 4 }, { isOnGround: false }));
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 3.5 }, { velocity: { y: -0.5 }, isOnGround: false }));
  // Down at ground height but the engine does not report contact yet: still airborne.
  world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: false }));
  assert.equal(world.dimension.sounds.length, 0, "no landing before the engine reports ground contact");

  world.step(() => world.truck.moveTo({ y: GROUND_Y }, { isOnGround: true }));
  const vents = world.dimension.sounds.filter((s) => s.soundId === "random.fizz");
  assert.equal(vents.length, 1, "Pneumatic Shock Absorption vents once on landing");
  const dust = world.dimension.particles.filter((p) => p.effectName === "minecraft:campfire_smoke_particle");
  assert.equal(dust.length, 4, "dust at each wheel");
});

test("riders are protected from the drop's fall damage until 8 ticks after landing", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver] });
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 4 }, { isOnGround: false }));
  assert.equal(world.input.protectedRiders.has("driver"), false, "no protection before a drop");

  world.step(() => world.truck.moveTo({ y: GROUND_Y + 3.5 }, { velocity: { y: -0.5 }, isOnGround: false }));
  assert.equal(world.input.protectedRiders.get("driver"), world.truck.id, "the fall start protects the riders");

  const landed = world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true }));
  while (world.tick < landed + 8) {
    world.step();
    assert.ok(world.input.protectedRiders.has("driver"), `still protected at landing + ${world.tick - landed}`);
  }
  world.step();
  assert.equal(world.input.protectedRiders.has("driver"), false, "protection ends with the landing window");
});

// The engine detaches the driver right after landing and refuses to reseat until `refuseUntil`.
// `beforeReseat(driver)` runs on the last refused tick, just before the engine would accept.
function detachAfterLanding(refuseFor, { beforeReseat } = {}) {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver] });
  const landed = dropFrom(world, GROUND_Y + 3);
  const rideable = world.truck.getComponent("minecraft:rideable");
  const reseat = rideable.addRider;
  let refusing = true;
  world.truck.getComponent = () => ({
    getRiders: rideable.getRiders,
    addRider: (rider) => (refusing ? false : reseat(rider)),
  });
  const detachedAt = world.step(() => world.truck.detach(driver));
  while (world.tick < detachedAt + refuseFor) world.step();
  beforeReseat?.(driver);
  refusing = false;
  world.step();
  return { world, driver, landed, detachedAt };
}

test("a rider the engine detaches after a 3-block landing is reseated within 8 ticks of the landing", () => {
  const { world, driver, landed } = detachAfterLanding(6);
  assert.equal(world.tick, landed + 8);
  assert.ok(world.truck.seated.includes(driver), "reseated on the last tick of the window");
});

test("the retention window is bounded: no reseat once it has passed", () => {
  const { world, driver, landed } = detachAfterLanding(7);
  assert.equal(world.tick, landed + 9);
  assert.ok(!world.truck.seated.includes(driver), "no reseat after the window");
  assert.equal(world.input.protectedRiders.has("driver"), false);
});

test("a protected rider who sneaks during the retention window is not pulled back into the seat", () => {
  const { world, driver, landed } = detachAfterLanding(3, {
    beforeReseat: (rider) => {
      rider.isSneaking = true;
    },
  });
  assert.ok(world.tick <= landed + 8, "still inside the retention window");
  assert.ok(!world.truck.seated.includes(driver), "Sneak is a deliberate exit even while the window is open");
});

// A truck with both seats taken that has just landed after a drop of `height`, with the engine's motion.
function landedTogether(height) {
  const { world, driver, passenger } = twoSeats();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + height }));
  fallFromRest(world, height);
  return { world, driver, passenger, landed: world.tick };
}

test("after a step down of 1 or 2 blocks, a rider who leaves is let go from the landing on", () => {
  for (const height of [1, 2]) {
    for (const after of [1, 2, 8]) {
      const { world, driver, landed } = landedTogether(height);
      while (world.tick < landed + after - 1) world.step();
      world.step(() => world.truck.detach(driver));
      for (let i = 0; i < 12; i++) world.step();
      assert.deepEqual(seatOrder(world), ["passenger"], `${height}-block step, left ${after} ticks after landing: stays out`);
      assert.equal(world.input.protectedRiders.has("driver"), false, "and no longer protected");
    }
  }
});

test("a rider seen to have left on the very tick a small step ends is let go", () => {
  const { world, driver } = twoSeats();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 1 }));
  for (const [y, vy] of [[0.88, -0.12], [0.66, -0.22], [0.32, -0.34]]) {
    world.step(() => world.truck.moveTo({ y: GROUND_Y + y }, { velocity: { y: vy }, isOnGround: false }));
  }
  world.step(() => {
    world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true });
    world.truck.detach(driver);
  });
  assert.deepEqual(seatOrder(world), ["passenger"]);
});

test("driving down a step the truck never leaves the ground on does not undo an exit", () => {
  const { world, driver } = twoSeats();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 1 }));
  world.step(() => {
    world.truck.moveTo({ y: GROUND_Y + 0.5 }, { velocity: { y: -0.5 }, isOnGround: true });
    world.truck.detach(driver);
  });
  assert.deepEqual(seatOrder(world), ["passenger"]);
});

test("after a 3-block drop exits are undone for 8 ticks from the landing, however often a rider leaves", () => {
  const { world, passenger, landed } = landedTogether(3);
  for (const after of [1, 4, 8]) {
    while (world.tick < landed + after - 1) world.step();
    world.step(() => world.truck.detach(passenger));
    assert.deepEqual(seatOrder(world), ["driver", "passenger"], `left ${after} ticks after landing: put back`);
  }
  world.step(() => world.truck.detach(passenger));
  assert.deepEqual(seatOrder(world), ["driver"], "left 9 ticks after landing: let go");
});

test("a small step right after a 3-block landing does not cut its 8 ticks short", () => {
  const { world, driver, landed } = landedTogether(4);
  world.step(() => world.truck.moveTo({ y: GROUND_Y - 0.5 }, { velocity: { y: -0.5 }, isOnGround: true }));
  world.step(() => world.truck.detach(driver));
  world.step();
  assert.deepEqual(seatOrder(world), ["driver", "passenger"], "left 2 ticks after the 4-block landing");
  while (world.tick < landed + 8) world.step();
  world.step(() => world.truck.detach(driver));
  assert.deepEqual(seatOrder(world), ["passenger"], "left 9 ticks after it");
});

test("a rider let go after a small step is not pulled back by the next step", () => {
  const { world, driver } = landedTogether(1);
  world.step(() => world.truck.detach(driver));
  fallFromRest(world, 1);
  world.step();
  assert.deepEqual(seatOrder(world), ["passenger"]);
});

test("a second fall that begins within 8 ticks of a landing protects the riders until it lands", () => {
  const { world } = landedTogether(4);
  const top = world.truck.location.y;
  for (let i = 1; i <= 12; i++) {
    world.step(() => world.truck.moveTo({ y: top - i * 0.6 }, { velocity: { y: -0.6 }, isOnGround: false }));
    for (const rider of ["driver", "passenger"]) assert.ok(world.input.protectedRiders.has(rider), `${rider}, ${i} ticks into the fall`);
  }
  world.step(() => world.truck.moveTo({ y: top - 7.5 }, { velocity: { y: 0 }, isOnGround: true }));
  assert.equal(world.input.protectedRiders.size, 2, "on the second landing");
});

test("a rider who got out after a small step and boarded again is protected in the next fall", () => {
  const { world, passenger } = landedTogether(1);
  world.step(() => world.truck.detach(passenger));
  world.step(() => world.truck.seated.push(passenger));
  fallFromRest(world, 4);
  assert.equal(world.input.protectedRiders.get("passenger"), world.truck.id);
});

test("one rider's repeated exits do not hold up the other's", () => {
  const { world, driver, passenger, landed } = landedTogether(3);
  for (const after of [2, 5, 8]) {
    while (world.tick < landed + after - 1) world.step();
    world.step(() => world.truck.detach(passenger));
  }
  world.step(() => world.truck.detach(driver));
  assert.deepEqual(seatOrder(world), ["passenger"], "the driver leaves 9 ticks after landing");
});

test("a rider who leaves in the air is put back until the landing, even on a small step", () => {
  const { world, driver } = twoSeats();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 2 }));
  for (const [y, vy] of [[1.88, -0.12], [1.66, -0.22], [1.32, -0.34]]) {
    world.step(() => world.truck.moveTo({ y: GROUND_Y + y }, { velocity: { y: vy }, isOnGround: false }));
  }
  world.step(() => {
    world.truck.moveTo({ y: GROUND_Y + 0.88 }, { velocity: { y: -0.44 }, isOnGround: false });
    world.truck.detach(driver);
  });
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 0.35 }, { velocity: { y: -0.53 }, isOnGround: false }));
  assert.deepEqual(seatOrder(world), ["driver", "passenger"]);
});

test("a rider detached on the tick a fall starts is reseated, protected, and the drop still counts", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver] });
  const zombie = createFakeEntity({ location: { x: 2, y: GROUND_Y, z: 0.5 } });
  world.dimension.entities.push(zombie);
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 3 }, { isOnGround: false }));
  world.step(() => {
    world.truck.moveTo({ y: GROUND_Y + 2.5 }, { velocity: { y: -0.5 }, isOnGround: false });
    world.truck.detach(driver);
  });
  assert.ok(world.truck.seated.includes(driver), "the engine detachment is undone");
  assert.equal(world.input.protectedRiders.get("driver"), world.truck.id);
  world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true }));
  assert.equal(zombie.damage.length, 1, "the 3-block drop Crush Stomps");
});

test("a rider detached early in a long drop stays protected for the whole fall, not just 8 ticks", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver] });
  // The engine refuses to reseat the rider for the rest of the drop.
  const rideable = world.truck.getComponent("minecraft:rideable");
  world.truck.getComponent = () => ({ getRiders: rideable.getRiders, addRider: () => false });

  const top = GROUND_Y + 14;
  world.step(() => world.truck.moveTo({ y: top }, { velocity: { y: 0 }, isOnGround: false }));
  world.step(() => world.truck.moveTo({ y: top - 1 }, { velocity: { y: -1 }, isOnGround: false }));
  world.step(() => {
    world.truck.moveTo({ y: top - 2 }, { velocity: { y: -1 }, isOnGround: false });
    world.truck.detach(driver);
  });
  assert.ok(!world.truck.seated.includes(driver), "the engine keeps the rider off");
  for (let y = top - 3; y > GROUND_Y; y--) {
    world.step(() => world.truck.moveTo({ y }, { velocity: { y: -1 }, isOnGround: false }));
    assert.equal(world.input.protectedRiders.get("driver"), world.truck.id, `still protected while falling at y=${y}`);
  }

  const landed = world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true }));
  assert.ok(world.input.protectedRiders.has("driver"), "protected on landing");
  while (world.tick < landed + 8) {
    world.step();
    assert.ok(world.input.protectedRiders.has("driver"), `still protected at landing + ${world.tick - landed}`);
  }
  world.step();
  assert.equal(world.input.protectedRiders.has("driver"), false, "protection ends with the landing window");
});

test("on steady ground a rider who leaves is let go; over liquid the rider is set down on dry land", () => {
  // In the real client a Sneak exit never reads as sneaking (Client Input Run), so on steady ground,
  // outside any drop or landing window, every exit counts as deliberate (user decision 2026-10-05).
  {
    const rider = createFakePlayer({ id: "rider" });
    const world = scene({ riders: [rider] });
    world.step();
    world.input.protectedRiders.set("rider", world.truck.id);
    world.step(() => world.truck.detach(rider));
    assert.ok(!world.truck.seated.includes(rider), "not pulled back into the seat");
    assert.equal(world.input.protectedRiders.has("rider"), false, "and no longer protected");
  }
  // Sneaking on land: the rider leaves, dismounts to the side of the driver door, and loses protection.
  {
    const rider = createFakePlayer({ id: "rider" });
    const world = scene({ riders: [rider] });
    world.step();
    world.input.protectedRiders.set("rider", world.truck.id);
    rider.isSneaking = true;
    world.step(() => world.truck.detach(rider));
    assert.ok(!world.truck.seated.includes(rider));
    assert.equal(rider.teleports.length, 1, "teleported out of the cab");
    const { location } = rider.teleports[0];
    assert.ok(location.x > world.truck.location.x + 1.125, "dismount is out to the side of the driver door to the side of the truck");
    assert.equal(location.y, GROUND_Y, "feet on the ground");
    assert.equal(world.input.protectedRiders.has("rider"), false);
  }
  // Sneaking over water: set down on the nearest dry footing (the roof does not hold a player).
  {
    const rider = createFakePlayer({ id: "rider" });
    const world = scene({ riders: [rider], isOnGround: false });
    world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:water");
    world.step();
    world.input.protectedRiders.set("rider", world.truck.id);
    rider.isSneaking = true;
    world.step(() => world.truck.detach(rider));
    assert.ok(!world.truck.seated.includes(rider));
    assert.equal(world.input.protectedRiders.has("rider"), false, "a deliberate exit over liquid ends protection");
    assert.equal(rider.teleports.length, 1);
    const { location, options } = rider.teleports[0];
    assert.equal(location.y, GROUND_Y, "feet on the stone beside the water");
    assert.equal(world.dimension.typeAt(Math.floor(location.x), GROUND_Y - 1, Math.floor(location.z)), "minecraft:stone");
    assert.equal(world.dimension.typeAt(Math.floor(location.x), GROUND_Y, Math.floor(location.z)), "minecraft:air");
    assert.ok(Math.hypot(location.x - 0.5, location.z - 0.5) <= 1.5, "the nearest dry block");
    assert.equal(options.dimension, world.dimension);
  }
});

// The door is fixed to the truck's facing, not to where it last moved: a driver who leaves while the truck
// still rolls backward, or slides sideways in a Handbrake Drift, is set down out of the driver's door.
// The truck faces +Z (yaw 0) at (0.5, 61, 0.5) and the fake engine moves it this tick; the door point is
// 1.8 blocks to +X and 0.15 to +Z of where the truck now is.
test("a driver who leaves while reversing or sliding is set down out of the driver's door of the truck's facing", () => {
  const at6 = (p) => ({ x: +p.x.toFixed(6), y: +p.y.toFixed(6), z: +p.z.toFixed(6) });
  for (const [motion, moved, expected] of [
    ["reversing", { z: 0.2 }, { x: 2.3, y: GROUND_Y, z: 0.35 }],
    ["sliding to +X", { x: 0.8 }, { x: 2.6, y: GROUND_Y, z: 0.65 }],
  ]) {
    const driver = createFakePlayer({ id: "driver" });
    const world = scene({ riders: [driver] });
    world.step();
    world.step(() => {
      world.truck.moveTo(moved);
      world.truck.detach(driver);
    });
    assert.equal(driver.teleports.length, 1, `${motion}: set down once`);
    assert.deepEqual(at6(driver.teleports[0].location), expected, `${motion}: out of the driver's door`);
  }
});

// Liquid in every column within reach of the truck: no dry footing to set a rider down on.
function liquidAllAround(liquid) {
  const rider = createFakePlayer({ id: "rider" });
  const world = scene({ riders: [rider], isOnGround: false });
  world.dimension.fillLayer(GROUND_Y, liquid, 0, 0, 8);
  world.step();
  world.input.protectedRiders.set("rider", world.truck.id);
  rider.isSneaking = true;
  world.step(() => world.truck.detach(rider));
  return { rider, world };
}

test("Sneak over lava with no dry land in reach keeps the rider seated", () => {
  const { rider, world } = liquidAllAround("minecraft:lava");
  assert.ok(world.truck.seated.includes(rider), "not dropped into the lava");
  assert.equal(rider.teleports.length, 0);
});

test("Sneak over water with no dry land in reach lets the rider swim", () => {
  const { rider, world } = liquidAllAround("minecraft:water");
  assert.ok(!world.truck.seated.includes(rider));
  assert.equal(rider.teleports.length, 0);
  assert.equal(world.input.protectedRiders.has("rider"), false, "a deliberate exit ends protection");
});

// Drop a truck and its riders from `height` above a deep pool and let it settle afloat, with the vertical motion measured
// for an 8-block drop (run bbc0612d: it never reads as on the ground).
function splash({ height = 8, liquid = "minecraft:water", riders = [createFakePlayer({ id: "driver" })] } = {}) {
  const world = scene({ riders, isOnGround: false });
  world.dimension.waterlogged.add("minecraft:coral_fan");
  world.dimension.fillLayer(GROUND_Y - 1, liquid, 0, 0, 12);
  world.dimension.fillLayer(GROUND_Y - 2, liquid, 0, 0, 12);
  world.dimension.fillLayer(GROUND_Y - 3, liquid, 0, 0, 12);
  const fall = (y, vy) => world.step(() => world.truck.moveTo({ y: GROUND_Y + y }, { velocity: { y: vy }, isOnGround: false }));
  fall(height, 0);
  for (let y = height - 0.5; y > 0; y -= 1) fall(y, -1);
  for (const [y, vy] of [[-1, -0.9], [-1.6, -0.5], [-1.9, -0.2], [-1.95, 0]]) fall(y, vy);
  return { world, riders };
}

test("a drop into deep water or lava is over once the truck floats: a rider who leaves is not put back", () => {
  for (const liquid of ["minecraft:water", "minecraft:lava"]) {
    const { world, riders: [driver] } = splash({ liquid });
    assert.ok(world.truck.seated.includes(driver));
    world.dimension.setBlock(3, GROUND_Y - 1, 0, "minecraft:stone"); // dry land in reach
    world.step(() => world.truck.detach(driver));
    for (let i = 0; i < 3; i++) world.step();
    assert.ok(!world.truck.seated.includes(driver), `${liquid}: stays out`);
    assert.deepEqual(driver.teleports.map((t) => t.location), [{ x: 3.5, y: GROUND_Y, z: 0.5 }], `${liquid}: set down on the dry land`);
  }
});

test("a drop into underwater plants, a bubble column or coral ends as one into water does: the truck drives and lets a rider out", () => {
  // Each reads as its own block type, not as water, and a truck floats in it off the ground (run a2471823).
  for (const block of ["minecraft:seagrass", "minecraft:kelp", "minecraft:bubble_column", "minecraft:coral_fan"]) {
    const { world, riders: [driver] } = splash({ liquid: block });
    assert.ok(drivesWhenPressing(world, "driver"), `${block}: W drives the truck`);
    world.input.driverInput = fixedInput();
    world.step(() => world.truck.detach(driver));
    for (let i = 0; i < 3; i++) world.step();
    assert.ok(!world.truck.seated.includes(driver), `${block}: the driver gets out`);
    assert.equal(driver.teleports.length, 0, `${block} is not dry land`);
  }
});

// A truck on a floor of waterlogged slabs bobs 0.50 to 0.63 above their floor and hardly ever reads as on the ground
// (run f934aa65).
function onWetSlabs() {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], truckAt: { x: 0.5, y: GROUND_Y + 0.54, z: 0.5 }, isOnGround: false, driverInput: fixedInput({ forward: 1 }) });
  world.dimension.fillLayer(GROUND_Y, "minecraft:oak_slab");
  world.dimension.waterlogged.add("minecraft:oak_slab");
  return { world, driver };
}

test("on a floor of waterlogged slabs the truck drives without climbing the next slab", () => {
  const { world } = onWetSlabs();
  for (const y of [0.54, 0.5, 0.56, 0.61, 0.63, 0.57]) world.step(() => world.truck.moveTo({ y: GROUND_Y + y }));
  assert.ok(world.truck.impulses.some((i) => i.z > 0), "W drives the truck");
  assert.ok(world.truck.impulses.every((i) => i.y <= 0), "no Shoreline Step-Up lift");
  world.dimension.setBlock(0, GROUND_Y + 1, 2, "minecraft:stone");
  world.step();
  assert.ok(world.truck.impulses.at(-1).y > 0, "a block on the slabs is climbed");
});

test("from a waterlogged slab the truck climbs what stands higher than its wheels, and only that", () => {
  // Beyond the slab under the truck's middle: a dry slab is level with it; stairs, a fence and a full block are not.
  for (const [ahead, isWet, climbs] of [
    ["minecraft:tuff_slab", false, false], ["minecraft:tuff_slab", true, false], ["minecraft:stone", false, true],
    ["minecraft:oak_stairs", false, true], ["minecraft:oak_stairs", true, true], ["minecraft:oak_fence", true, true],
  ]) {
    const { world } = onWetSlabs();
    if (isWet) world.dimension.waterlogged.add(ahead);
    for (let x = -3; x <= 3; x++) world.dimension.setBlock(x, GROUND_Y, 1, ahead);
    world.step();
    assert.equal(world.truck.impulses.some((i) => i.y > 0), climbs, `${isWet ? "waterlogged" : "dry"} ${ahead}`);
  }
});

test("Sneak on a floor of waterlogged slabs lets the driver out at the door, as on dry ground", () => {
  for (const z of [0.5, 0.9]) {
    const { world, driver } = onWetSlabs();
    world.step(() => world.truck.moveTo({ z }));
    world.step(() => world.truck.detach(driver));
    const { location } = driver.teleports.at(-1);
    assert.equal(location.y, GROUND_Y + 1);
    assert.ok(location.x > 0.5 + 1.125 + 0.3 && Math.abs(location.z - z) < 1, `out of the driver's door, at (${location.x}, ${location.z})`);
  }
});

test("Sneak beside a jetty of waterlogged slabs sets the rider down on it", () => {
  const { world, riders: [driver] } = splash();
  world.dimension.waterlogged.add("minecraft:oak_slab");
  world.dimension.setBlock(3, GROUND_Y - 1, 0, "minecraft:oak_slab");
  world.step(() => world.truck.detach(driver));
  assert.deepEqual(driver.teleports.map((t) => t.location), [{ x: 3.5, y: GROUND_Y, z: 0.5 }]);
});

test("while the truck still plunges, a rider who leaves is put back", () => {
  const driver = createFakePlayer({ id: "driver" });
  const { world } = splash({ riders: [driver] });
  world.step(() => {
    world.truck.moveTo({ y: GROUND_Y - 2.4 }, { velocity: { y: -0.5 }, isOnGround: false });
    world.truck.detach(driver);
  });
  assert.ok(world.truck.seated.includes(driver));
});

test("climbing ashore after a drop into liquid is no landing, and the riders' fall protection has ended", () => {
  const { world, riders: [driver] } = splash();
  const zombie = createFakeEntity({ location: { x: 2, y: GROUND_Y, z: 0.5 } });
  world.dimension.entities.push(zombie);
  for (let i = 0; i < 9; i++) world.step(() => world.truck.moveTo({}, { velocity: { y: 0 } }));
  assert.equal(world.input.protectedRiders.has("driver"), false, "no fall protection while afloat");
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 0.1 }, { velocity: { y: 0.4 } }));
  world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true }));
  world.step();
  assert.ok(world.truck.seated.includes(driver));
  assert.equal(zombie.damage.length, 0, "no Crush Stomp");
  assert.equal(world.dimension.sounds.filter((s) => ["random.explode", "random.fizz"].includes(s.soundId)).length, 0, "no landing sounds");
  assert.equal(world.dimension.particles.filter((p) => p.effectName === "minecraft:campfire_smoke_particle").length, 0, "no dust");
});

// Minecraft itself dismounts a rider who presses Space (Jump), which the add-on uses as the handbrake.
// Unlike Sneak, the Jump button stays readable: pressed the tick before the exit and for several ticks
// after (Client Input Run, docs/STATE.md). Such an exit is undone, on steady ground too.
function jumpInput(jumping) {
  return { movement: () => ({ x: 0, y: 0 }), handbrake: (player) => jumping.has(player.id) };
}

test("a rider the engine dismounts while Space is held is put back, driver or passenger", () => {
  for (const seat of [0, 1]) {
    const riders = [createFakePlayer({ id: "driver" }), createFakePlayer({ id: "passenger" })];
    const jumping = new Set();
    const world = scene({ riders, driverInput: jumpInput(jumping) });
    world.step();
    const rider = riders[seat];
    jumping.add(rider.id);
    world.step(() => world.truck.detach(rider));
    assert.ok(world.truck.seated.includes(rider), `seat ${seat}: Space is the handbrake, not an exit`);
  }
});

test("a Space tap released just before the dismount is seen still counts as Space", () => {
  const rider = createFakePlayer({ id: "rider" });
  const jumping = new Set(["rider"]);
  const world = scene({ riders: [rider], driverInput: jumpInput(jumping) });
  world.step(); // Jump pressed while seated
  jumping.delete("rider");
  world.step(() => world.truck.detach(rider));
  assert.ok(world.truck.seated.includes(rider), "Jump pressed on the tick before the exit");
});

test("an exit without Space on steady ground is still let go, even after an old Space press", () => {
  const rider = createFakePlayer({ id: "rider" });
  const jumping = new Set(["rider"]);
  const world = scene({ riders: [rider], driverInput: jumpInput(jumping) });
  world.step();
  jumping.delete("rider");
  for (let i = 0; i < 10; i++) world.step();
  world.step(() => world.truck.detach(rider));
  assert.ok(!world.truck.seated.includes(rider), "a Space press long before is not this exit's cause");
});

test("with Jump locked (#40) Space cannot dismount, so a rider who leaves holding Space left by Sneak", () => {
  const rider = createFakePlayer({ id: "rider" });
  const jumping = new Set(["rider"]);
  const world = scene({ riders: [rider], driverInput: jumpInput(jumping) });
  rider.inputPermissions.setPermissionCategory(6, false); // InputPermissionCategory.Jump, as main.js locks it
  world.step();
  world.step(() => world.truck.detach(rider));
  assert.ok(!world.truck.seated.includes(rider), "handbrake held, then Shift: the rider is let go");
});

// A rider the add-on puts back returns to the seat they left. addRider appends and the engine seats riders
// in list order (BDS run bc1ec0a3: ejecting the driver moved the passenger to the Driver Seat), so putting
// the driver back behind a seated passenger would hand the passenger the controls.
function twoSeats({ driverInput, isOnGround = true } = {}) {
  const riders = [createFakePlayer({ id: "driver" }), createFakePlayer({ id: "passenger" })];
  const world = scene({ riders, driverInput, isOnGround });
  return { world, driver: riders[0], passenger: riders[1] };
}
const seatOrder = (world) => world.truck.seated.map((rider) => rider?.id);

// One tick of full W from `pressing` alone, from rest: did the truck get a push?
function drivesWhenPressing(world, pressing) {
  world.input.driverInput = { movement: (player) => ({ x: 0, y: player.id === pressing ? 1 : 0 }), handbrake: () => false };
  const seen = world.truck.impulses.length;
  world.step();
  return world.truck.impulses.length > seen;
}

function assertDriverHasTheControls(world) {
  assert.equal(drivesWhenPressing(world, "passenger"), false, "the passenger's W does not move the truck");
  assert.equal(drivesWhenPressing(world, "driver"), true, "the driver's W does");
}

test("a driver the engine detaches mid-drop with a passenger aboard is put back in the Driver Seat, ahead of the passenger", () => {
  const { world, driver } = twoSeats();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 6 }, { velocity: { y: 0 }, isOnGround: false }));
  world.step(() => {
    world.truck.moveTo({ y: GROUND_Y + 5.5 }, { velocity: { y: -0.5 }, isOnGround: false });
    world.truck.detach(driver);
  });
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 4.5 }, { velocity: { y: -1 }, isOnGround: false }));
  assert.deepEqual(seatOrder(world), ["driver", "passenger"], "back in the seat they left within 2 ticks");
  assert.equal(world.input.protectedRiders.get("passenger"), world.truck.id, "the passenger stays protected");
  world.step(() => world.truck.moveTo({ y: GROUND_Y }, { velocity: { y: 0 }, isOnGround: true }));
  assert.deepEqual(seatOrder(world), ["driver", "passenger"], "and lands that way");
  assertDriverHasTheControls(world);
});

test("a driver put back after a Space dismount keeps the Driver Seat ahead of the passenger", () => {
  const jumping = new Set(["driver"]);
  const { world, driver } = twoSeats({ driverInput: jumpInput(jumping) });
  world.step();
  world.step(() => world.truck.detach(driver));
  world.step();
  assert.deepEqual(seatOrder(world), ["driver", "passenger"]);
  assertDriverHasTheControls(world);
});

test("a driver kept seated over lava with no dry land keeps the Driver Seat ahead of the passenger", () => {
  const { world, driver } = twoSeats({ isOnGround: false });
  world.dimension.fillLayer(GROUND_Y, "minecraft:lava", 0, 0, 8);
  world.step();
  driver.isSneaking = true;
  world.step(() => world.truck.detach(driver));
  world.step();
  assert.deepEqual(seatOrder(world), ["driver", "passenger"]);
  assertDriverHasTheControls(world);
});

test("a driver the engine refuses to reseat for a while returns to the Driver Seat once accepted; the passenger is never unseated meanwhile", () => {
  const { world, driver } = twoSeats();
  dropFrom(world, GROUND_Y + 3);
  const rideable = world.truck.getComponent("minecraft:rideable");
  let refusing = true;
  world.truck.getComponent = () => ({
    getRiders: rideable.getRiders,
    addRider: (rider) => (refusing && rider === driver ? false : rideable.addRider(rider)),
    ejectRider: rideable.ejectRider,
  });
  const detachedAt = world.step(() => world.truck.detach(driver));
  while (world.tick < detachedAt + 3) {
    world.step();
    assert.deepEqual(seatOrder(world), ["passenger"], `the passenger keeps the seat while the engine refuses the driver (+${world.tick - detachedAt})`);
  }
  assert.deepEqual(world.truck.ejections, [], "nobody is taken off for a reseat the engine refused");
  refusing = false;
  world.step();
  world.step();
  assert.deepEqual(seatOrder(world), ["driver", "passenger"], "2 ticks after the engine accepts the driver");
  assertDriverHasTheControls(world);
});

test("a Sneak exit soon after a Space re-seat is let go: Space opens no drop window", () => {
  const rider = createFakePlayer({ id: "rider" });
  const jumping = new Set(["rider"]);
  const world = scene({ riders: [rider], driverInput: jumpInput(jumping) });
  world.step();
  world.step(() => world.truck.detach(rider));
  assert.ok(world.truck.seated.includes(rider), "the Space dismount is undone");
  jumping.delete("rider");
  for (let i = 0; i < 4; i++) world.step();
  world.step(() => world.truck.detach(rider));
  assert.ok(!world.truck.seated.includes(rider), "released the handbrake, then left by Sneak 5 ticks later");
  for (let i = 0; i < 4; i++) world.step();
  assert.ok(!world.truck.seated.includes(rider), "and stays out");
});

test("liquid propulsion follows the driver's W input and crosses at overland speed", () => {
  for (const [liquid, retention] of [
    ["minecraft:water", LIQUID_DRAG_RETENTION.water], ["minecraft:lava", LIQUID_DRAG_RETENTION.lava],
    ["minecraft:flowing_water", LIQUID_DRAG_RETENTION.water], ["minecraft:flowing_lava", LIQUID_DRAG_RETENTION.lava],
  ]) {
    const driver = createFakePlayer({ id: "driver" });
    const world = scene({ riders: [driver], isOnGround: false, driverInput: fixedInput({ forward: 1 }) });
    world.dimension.setBlock(0, GROUND_Y, 0, liquid);
    world.step();
    assert.equal(world.truck.impulses.length, 1, `${liquid}: W pushes the floating truck`);
    const push = world.truck.impulses[0];
    assert.equal(push.y, 0);
    assert.ok(Math.abs(push.z - DRIVING.acceleration / retention) < 1e-12, `${liquid}: velocity divided by drag retention`);
  }

  // No throttle, no push; nobody seated, no push even if keys are "held".
  for (const [riders, driverInput] of [[[createFakePlayer()], fixedInput()], [[], fixedInput({ forward: 1 })]]) {
    const world = scene({ riders, isOnGround: false, driverInput });
    world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:water");
    world.step();
    assert.equal(world.truck.impulses.length, 0);
  }
});

// Shoreline Step-Up against a bank whose top is `aboveSurface` blocks above the liquid surface
// (bank height counts above the surface: 0 is flush, 1 and 2 are climbed, 3 is a wall). A small
// engine stands in for Bedrock: it moves the truck by the velocity set last tick, then applies
// drag (the order measured in docs/agents/bedrock-physics.md). The bank face (z = 2) stops the
// truck's 2.25-wide collision box until its bottom clears the top. The truck floats in from
// z = -20 so it meets the bank at speed. verticalRetention 0.1 models lava cutting a lift.
// Options: forward(truck) gives W each tick; deep floats the truck in a second liquid block
// under the surface one; floatY overrides where buoyancy holds it; stuck stops any rise (a
// ceiling), so a lift can never finish.
function shorelineClimb(aboveSurface, {
  verticalRetention = 0.8, ticks = 60, forward = () => 1, deep = false, floatY: floatAt, stuck = false,
  heightAt = () => aboveSurface, plant, x: truckX = 0.5, yaw = 0, wallFrom,
} = {}) {
  const driver = createFakePlayer({ id: "driver" });
  const floatY = floatAt ?? (deep ? GROUND_Y - 0.4 : GROUND_Y + 0.6); // inside a water block
  let truck;
  const driverInput = {
    movement: () => ({ x: 0, y: forward(truck) }),
    handbrake: () => false,
  };
  const world = scene({ riders: [driver], truckAt: { x: truckX, y: floatY, z: -19.5 }, isOnGround: false, driverInput });
  truck = world.truck;
  truck.rotation.y = yaw;
  const stopZ = 2 - 1.125;
  const bottom = deep ? GROUND_Y - 1 : GROUND_Y;
  for (let x = -3; x <= 3; x++) {
    for (let z = -22; z <= 1; z++) {
      for (let y = bottom; y <= GROUND_Y; y++) world.dimension.setBlock(x, y, z, "minecraft:water");
    }
    for (let z = 2; z <= 12; z++) {
      for (let y = bottom; y <= GROUND_Y + heightAt(x); y++) world.dimension.setBlock(x, y, z, "minecraft:dirt");
      if (plant) world.dimension.setBlock(x, GROUND_Y + 1 + heightAt(x), z, plant);
    }
    // A wall 3 above the surface along the truck's side, all the way to the bank.
    for (let z = -22; wallFrom !== undefined && x >= wallFrom && z <= 1; z++) {
      for (let y = bottom; y <= GROUND_Y + 3; y++) world.dimension.setBlock(x, y, z, "minecraft:stone");
    }
  }
  const top = GROUND_Y + 1 + aboveSurface;
  const lifts = []; // [tick, y] for every purely vertical impulse (the lift; driving has y 0)
  let seen = 0;
  let velocity = { x: 0, y: 0, z: 0 };
  let peak = truck.location.y;
  let climbedAt;
  let contactAt;
  for (let t = 0; t < ticks; t++) {
    world.step(() => {
      for (const impulse of truck.impulses.slice(seen)) {
        velocity = { x: velocity.x + impulse.x, y: velocity.y + impulse.y, z: velocity.z + impulse.z };
        if (impulse.x === 0 && impulse.z === 0 && impulse.y !== 0) lifts.push([t - 1, impulse.y]);
      }
      seen = truck.impulses.length;
      let { y, z } = truck.location;
      if (stuck) velocity.y = Math.min(velocity.y, 0);
      y += velocity.y;
      if (y >= top - 1e-9 || z > stopZ + 1e-9 || z + velocity.z < stopZ) {
        z += velocity.z;
      } else {
        z = stopZ; // the face holds it below the top
        velocity.z = 0;
        contactAt ??= t;
      }
      const onBank = z > stopZ + 0.05 && y <= top;
      if (onBank) {
        y = top;
        velocity.y = 0;
      }
      velocity.y = velocity.y * verticalRetention - 0.08;
      if (!onBank && y <= floatY) {
        y = floatY; // buoyancy holds it at the surface
        velocity.y = 0;
      }
      peak = Math.max(peak, y);
      if (climbedAt === undefined && onBank) climbedAt = t;
      truck.moveTo({ y, z }, { velocity, isOnGround: onBank });
    });
  }
  return { climbedAt, contactAt, peak: peak - top, truck, top, lifts, floatY };
}

test("Shoreline Step-Up climbs flush, 1- and 2-above banks within a second in water and lava", () => {
  for (const [medium, verticalRetention] of [["water", 0.8], ["lava-like clipping", 0.1]]) {
    for (const aboveSurface of [0, 1, 2]) {
      const { climbedAt, contactAt, peak } = shorelineClimb(aboveSurface, { verticalRetention });
      const label = `${medium}, bank ${aboveSurface} above the surface`;
      const took = climbedAt - (contactAt ?? climbedAt);
      assert.ok(climbedAt !== undefined && took <= 20, `${label}: up on the bank within 20 ticks of contact (contact ${contactAt}, up ${climbedAt})`);
      assert.ok(peak <= 0.5, `${label}: not launched (peak +${peak.toFixed(2)} over the top)`);
    }
  }
});

// aboveSurface is the highest part in the truck's way: it is held at the face until it is above that.
test("on a bank of uneven height the truck climbs to the highest part in its way", () => {
  for (const verticalRetention of [0.8, 0.1]) {
    for (const [middle, side] of [[1, 2], [0, 1], [0, 2], [2, 1]]) {
      for (const sign of [1, -1]) {
        const highest = Math.max(middle, side);
        const { climbedAt, contactAt, peak, lifts } = shorelineClimb(highest, {
          verticalRetention, heightAt: (x) => (x * sign >= 1 ? side : middle),
        });
        const label = `${middle} in the middle, ${side} on side ${sign}, retention ${verticalRetention}`;
        assert.ok(climbedAt !== undefined && climbedAt - (contactAt ?? climbedAt) <= 20, `${label}: contact ${contactAt}, up ${climbedAt}`);
        assert.ok(peak <= 0.5, `${label}: peak +${peak.toFixed(2)}`);
        assert.ok(lifts.every(([t]) => t <= climbedAt + 3), `${label}: the lift ends once the truck is over the bank (${lifts.at(-1)[0]} vs ${climbedAt})`);
      }
    }
  }
});

test("a bank with a part 3 above the surface in the truck's way is not climbed", () => {
  for (const sign of [1, -1]) {
    const { climbedAt, lifts } = shorelineClimb(3, { ticks: 50, heightAt: (x) => (x * sign >= 1 ? 3 : 1) });
    assert.equal(climbedAt, undefined);
    assert.equal(lifts.length, 0, "no lift against it");
  }
});

// A truck floating at the face of a bank that starts at z 2, W held, its steps set by the test. bankTop(x, z) gives the
// bank's top layer above the surface; undefined is water. Returns the vertical velocity the lift asks for each tick.
function atTheBank({ x, z = 2 - 1.125, yaw = 0, bankTop }) {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], truckAt: { x, y: GROUND_Y + 0.6, z }, isOnGround: false, driverInput: fixedInput({ forward: 1 }) });
  world.truck.rotation.y = yaw;
  for (let bx = -8; bx <= 12; bx++) {
    for (let bz = -8; bz <= 12; bz++) {
      const top = bankTop(bx, bz);
      if (top === undefined) world.dimension.setBlock(bx, GROUND_Y, bz, "minecraft:water");
      else for (let y = 0; y <= top; y++) world.dimension.setBlock(bx, GROUND_Y + y, bz, "minecraft:dirt");
    }
  }
  return {
    world,
    // Where the engine has the truck this tick, falling by gravity; returns the vertical velocity it is given.
    liftAt(location) {
      const before = world.truck.impulses.length;
      world.step(() => world.truck.moveTo(location, { velocity: { y: -0.08 }, isOnGround: false }));
      return -0.08 + world.truck.impulses.slice(before).reduce((sum, i) => sum + i.y, 0);
    },
  };
}

test("sliding along a slanted bank, the truck is held up until its middle is over the bank", () => {
  // The bank's face runs diagonally; the truck slides along it with its middle over the water.
  const { liftAt } = atTheBank({ x: 0.5, z: -0.9, yaw: -45, bankTop: (x, z) => (x + z >= 2 ? 1 : undefined) });
  liftAt({});
  const top = GROUND_Y + 2;
  for (let step = 1; step <= 4; step++) {
    const rise = liftAt({ x: 0.5 + step * 0.8, y: top + 0.1, z: -0.9 - step * 0.8 });
    assert.ok(rise >= 0, `${(step * 1.13).toFixed(1)} blocks along the bank: let go at ${rise.toFixed(2)}`);
  }
  assert.ok(liftAt({ x: 3.5, y: top + 0.1, z: 1.5 }) < 0, "over the bank the lift lets go");
});

test("a higher part that comes in the way during the climb raises it", () => {
  const { liftAt } = atTheBank({ x: 1.7, bankTop: (x, z) => (z < 2 ? undefined : x >= 3 ? 1 : 0) });
  liftAt({});
  const flush = GROUND_Y + 1;
  assert.ok(liftAt({ y: flush + 0.2 }) < 0.01, "held at the flush bank's top");
  assert.ok(liftAt({ x: 1.95, y: flush + 0.2 }) > 0.3, "its side now meets the part 1 higher: up it goes");
});

test("a bank it gave up on is tried again once the truck has moved along it", () => {
  const { world, liftAt } = atTheBank({ x: 0.5, bankTop: (_, z) => (z < 2 ? undefined : 1) });
  const lifted = () => liftAt({ y: GROUND_Y + 0.6 }) > 0;
  for (let i = 0; i < SHORELINE_LIFT.maxTicks; i++) assert.ok(lifted(), "tries for maxTicks");
  for (let i = 0; i < 10; i++) assert.ok(!lifted(), "then leaves it");
  world.truck.location.x += 3;
  assert.ok(lifted(), "3 blocks along the bank it tries again");
});

test("a closed door on a bank stands in the way", () => {
  // 1 above the surface with a door on it: a wall to the truck, as a full block there would be.
  const { world, liftAt } = atTheBank({ x: 0.5, bankTop: (_, z) => (z < 2 ? undefined : 1) });
  for (const y of [2, 3]) world.dimension.setBlock(0, GROUND_Y + y, 2, "minecraft:iron_door");
  assert.ok(liftAt({}) < 0);
});

test("plants on a bank do not add to its height", () => {
  for (const aboveSurface of [0, 2]) {
    const { climbedAt, peak } = shorelineClimb(aboveSurface, { plant: "minecraft:short_grass" });
    assert.ok(climbedAt !== undefined, `bank ${aboveSurface} above the surface with grass on it is climbed`);
    assert.ok(peak <= 0.5, `peak +${peak.toFixed(2)}`);
  }
});

test("a high wall beside the truck does not keep it off the bank ahead, even steering into the wall", () => {
  // The truck's side is 0.02 from the wall at x 2; turned 20 degrees into it, W still pushes at the bank.
  const { climbedAt } = shorelineClimb(1, { x: 0.855, yaw: -20, wallFrom: 2, heightAt: (x) => (x >= 2 ? 3 : 1) });
  assert.ok(climbedAt !== undefined, "climbed");
});

test("a wall 3 blocks above the liquid surface is not a shoreline", () => {
  const { climbedAt, truck } = shorelineClimb(3, { ticks: 50 });
  assert.equal(climbedAt, undefined);
  assert.ok(truck.impulses.every((i) => i.y <= 0), "no Shoreline Step-Up lift");
});

test("a truck floating deeper than the surface block counts the bank from the surface", () => {
  // Floating in the lower of two water blocks: a bank 2 above the surface is still climbed and
  // a wall 3 above it is still refused.
  const two = shorelineClimb(2, { deep: true });
  assert.ok(two.climbedAt !== undefined, "bank 2 above the surface climbed from deeper water");
  const three = shorelineClimb(3, { deep: true, ticks: 50 });
  assert.equal(three.climbedAt, undefined, "wall 3 above the surface refused from deeper water");
  assert.equal(three.lifts.length, 0, "no lift against the wall");
  // Floating right at the surface (the truck's block is air above the water): no lift either.
  const atSurface = shorelineClimb(3, { floatY: GROUND_Y + 1, ticks: 50 });
  assert.equal(atSurface.climbedAt, undefined);
  assert.equal(atSurface.lifts.length, 0, "no lift against the wall from the surface");
});

test("releasing W mid-lift cancels the remaining climb", () => {
  let released = false;
  const result = shorelineClimb(2, {
    forward: (truck) => {
      if (truck.location.y >= GROUND_Y + 1.5) released = true;
      return released ? 0 : 1;
    },
  });
  const releaseLift = result.lifts.findIndex(([, y]) => y < 0);
  assert.ok(released && releaseLift >= 0, "a downward impulse cancels the lift on release");
  assert.ok(result.lifts.slice(releaseLift + 1).every(([, y]) => y <= 0), "no lift after release");
  assert.ok(result.peak < -0.4, `the truck does not keep climbing onto the bank (peak ${result.peak.toFixed(2)} vs top)`);
});

test("a lift that cannot finish gives up until W is pressed again", () => {
  const { maxTicks } = SHORELINE_LIFT;
  let tick = 0;
  // Hold W into a bank the truck cannot rise beside, release for one tick, then press again.
  const result = shorelineClimb(2, {
    stuck: true,
    ticks: 90,
    forward: () => (tick++ === 75 ? 0 : 1),
  });
  const ups = result.lifts.filter(([, y]) => y > 0).map(([t]) => t);
  const first = ups[0];
  assert.ok(first !== undefined, "the lift starts at the bank");
  const beforeRelease = ups.filter((t) => t < 75);
  assert.ok(beforeRelease.every((t) => t < first + maxTicks), `gave up after ${maxTicks} ticks: lifts at ${beforeRelease}`);
  assert.ok(ups.some((t) => t > 75), "pressing W again restarts the lift");
});

test("holding Jump is the handbrake and never launches the truck", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], driverInput: fixedInput({ handbrake: true }) });
  for (let i = 0; i < 5; i++) world.step();
  assert.ok(world.truck.impulses.length > 0, "a held handbrake holds the parked truck");
  assert.ok(world.truck.impulses.every((i) => i.y === 0), "no Suspension Jump (ADR-0017)");
});

test("Tire Trample damage scales with speed and hits a mob once per cooldown", () => {
  const hit = (speed) => {
    const world = scene();
    const zombie = createFakeEntity({ location: { x: 0.5, y: GROUND_Y, z: 3 } });
    world.dimension.entities.push(zombie);
    world.step(() => world.truck.moveTo({}, { velocity: { z: speed } }));
    world.step(() => world.truck.moveTo({}, { velocity: { z: speed } }));
    return { zombie, world };
  };
  assert.equal(hit(0.05).zombie.damage.length, 0, "a crawling truck does not trample");
  const slow = hit(0.2).zombie;
  const { zombie: fast, world } = hit(0.5);
  assert.equal(fast.damage.length, 1, "one hit within the cooldown");
  assert.ok(fast.damage[0].amount > slow.damage[0].amount, "faster hits harder");
  assert.equal(fast.damage[0].options.cause, "entityAttack");
  assert.equal(fast.damage[0].options.damagingEntity, world.truck);
  assert.ok(fast.impulses[0].z > 0, "knocked away from the truck");
  assert.equal(world.truck.damage.length, 0, "the truck never tramples itself");
});

test("the trample cooldown is 6 ticks: no repeat hit at +5, a fresh hit at +6", () => {
  const world = scene();
  const zombie = createFakeEntity({ location: { x: 0.5, y: GROUND_Y, z: 3 } });
  world.dimension.entities.push(zombie);
  const roll = () => world.step(() => world.truck.moveTo({}, { velocity: { z: 0.5 } }));
  let firstHit;
  for (let i = 0; i < 3 && firstHit === undefined; i++) {
    const t = roll();
    if (zombie.damage.length === 1) firstHit = t;
  }
  assert.notEqual(firstHit, undefined, "the rolling truck tramples the mob");
  while (world.tick < firstHit + 5) {
    roll();
    assert.equal(zombie.damage.length, 1, `still cooling down at +${world.tick - firstHit}`);
  }
  roll();
  assert.equal(zombie.damage.length, 2, "hit again once 6 ticks have passed");
});

test("the trample cooldown is per truck: a second truck still hits a mob the first just hit", () => {
  const world = scene();
  const other = createFakeTruck({ location: { x: 0.5, y: GROUND_Y, z: 5.5 } });
  const otherState = createTruckState();
  world.dimension.entities.push(other);
  const zombie = createFakeEntity({ location: { x: 0.5, y: GROUND_Y, z: 3 } });
  world.dimension.entities.push(zombie);

  const tick = world.step(() => world.truck.moveTo({}, { velocity: { z: 0.5 } }));
  assert.equal(zombie.damage.length, 1, "truck A tramples the mob");
  other.moveTo({}, { velocity: { z: -0.5 } });
  tickTruck(other, world.dimension, otherState, world.input, tick);
  assert.equal(zombie.damage.length, 2, "truck B is not shielded by truck A's cooldown");
  assert.equal(zombie.damage[1].options.damagingEntity, other);

  world.step(() => world.truck.moveTo({}, { velocity: { z: 0.5 } }));
  assert.equal(zombie.damage.length, 2, "truck A is still cooling down on that mob");
});

test("a heavy collision that halts the truck leaves the next tick's measured motion true", () => {
  const world = scene();
  const golem = createFakeEntity({ typeId: "minecraft:iron_golem", location: { x: 0.5, y: GROUND_Y, z: 3 } });
  world.dimension.entities.push(golem);
  world.step(() => world.truck.moveTo({}, { velocity: { z: 0.2 } }));
  assert.equal(world.truck.cleared, 1, "the slow hit on the golem halts the truck");

  // Next tick the truck has moved 0.5 blocks; the halt must leave prevX/Y/Z alone so dz reports
  // it. (The pre-refactor re-store wrote the tick-start location, already stored, so it was a
  // no-op: this guards motion measurement against writes from the halt, not a past regression.)
  const zombie = createFakeEntity({ location: { x: 0.5, y: GROUND_Y, z: 3.5 } });
  world.dimension.entities.push(zombie);
  world.step(() => world.truck.moveTo({ z: 1 }, { velocity: { z: 0 } }));
  assert.equal(zombie.damage.length, 1);
  assert.equal(zombie.damage[0].amount, 60, "trample speed is the true 0.5 blocks/tick moved (0.5 * 120)");
});

// A driven truck whose motion follows its velocity, as the engine moves it: drag, then the move
// (docs/agents/bedrock-physics.md, "Drag applies before the move"). It models no collision between the
// truck and a mob; the heavy_collision scenario covers that. The keys can change between ticks.
function drivenAt(typeId, mobAt, forward, { yaw = 0, ground = "minecraft:stone" } = {}) {
  const keys = { forward };
  const world = scene({
    riders: [createFakePlayer({ id: "driver" })],
    driverInput: { movement: () => ({ x: 0, y: keys.forward }), handbrake: () => false },
  });
  const { truck } = world;
  truck.rotation.y = yaw;
  world.dimension.fillLayer(GROUND_Y - 1, ground, 0, 0, 40);
  const applyImpulse = truck.applyImpulse;
  truck.applyImpulse = (impulse) => {
    applyImpulse(impulse);
    truck.velocity = { x: truck.velocity.x + impulse.x, y: 0, z: truck.velocity.z + impulse.z };
  };
  truck.clearVelocity = () => {
    truck.cleared += 1;
    truck.velocity = { x: 0, y: 0, z: 0 };
  };
  const mob = createFakeEntity({ typeId, location: { x: 0.5, y: GROUND_Y, z: 0.5, ...mobAt } });
  world.dimension.entities.push(mob);
  const drag = groundRetention(ground);
  const run = (ticks, until = () => false) => {
    for (let i = 0; i < ticks && !until(); i++) {
      world.step(() => {
        const velocity = { x: truck.velocity.x * drag, z: truck.velocity.z * drag };
        truck.moveTo({ x: truck.location.x + velocity.x, z: truck.location.z + velocity.z }, { velocity });
      });
    }
  };
  const driveIntoMob = () => {
    run(60, () => mob.damage.length > 0);
    assert.equal(mob.damage.length, 1, "the truck reached the mob");
  };
  // As above, then the key stays down for 10 ticks more; the mob must hold the truck all that time.
  const driveIntoHold = () => {
    driveIntoMob();
    const { x, z } = truck.location;
    run(10);
    const moved = Math.hypot(truck.location.x - x, truck.location.z - z);
    assert.ok(moved < 0.1, `the mob never held the truck: it moved ${moved.toFixed(2)} blocks in 10 ticks`);
    assert.equal(mob.damage.length, 1, "the held truck hit the mob again");
  };
  return { ...world, truck, mob, keys, run, driveIntoMob, driveIntoHold };
}

test("W held against a heavy mob after a low-speed hit: the truck stays put, builds no speed, and does not hit again", () => {
  for (const typeId of ["minecraft:iron_golem", "minecraft:warden"]) {
    for (const forward of [0.25, 1]) {
      const world = drivenAt(typeId, { z: 4.5 }, forward);
      world.driveIntoMob();
      const stoppedAt = world.truck.location.z;
      let fastest = 0;
      for (let i = 0; i < 60; i++) {
        world.run(1);
        fastest = Math.max(fastest, Math.abs(world.state.driving.speed));
      }
      const label = `${typeId}, input ${forward}`;
      assert.ok(Math.abs(world.truck.location.z - stoppedAt) < 0.1,
        `${label}: crept ${(world.truck.location.z - stoppedAt).toFixed(2)} blocks in 60 ticks`);
      assert.equal(fastest, 0, `${label}: throttle built up behind the hold`);
      assert.equal(world.mob.damage.length, 1, `${label}: one hit only`);
    }
  }
});

// groundRetention keeps all of a velocity on ice; the engine keeps 0.89 (docs/agents/bedrock-physics.md).
// Without friction these are the harder case; the heavy_collision scenario runs the engine's.
test("on ice, where friction stops nothing, a held truck stays still and hits once", () => {
  const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1, { ground: "minecraft:ice" });
  world.driveIntoMob();
  const hitAt = world.truck.location.z;
  world.run(200);
  assert.equal(world.mob.damage.length, 1, "one hit only");
  assert.ok(Math.abs(world.truck.location.z - hitAt) < 0.1, `slid ${(world.truck.location.z - hitAt).toFixed(2)} blocks in 200 ticks`);
});

test("on ice, letting go of W after the halt leaves the truck where it stopped", () => {
  const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1, { ground: "minecraft:ice" });
  world.driveIntoMob();
  const stoppedAt = world.truck.location.z;
  world.keys.forward = 0;
  world.run(60);
  assert.ok(Math.abs(world.truck.location.z - stoppedAt) < 0.1, `slid ${(world.truck.location.z - stoppedAt).toFixed(2)} blocks`);
});

// Collision-box widths: truck 2.25, iron golem 1.4, warden 0.9. A golem's body crosses the edge of the truck's
// path until its center is 1.825 to the side, a warden's until 1.575.
test("a heavy mob off to one side holds the truck exactly when its body reaches into the truck's path", () => {
  for (const [typeId, side, holds] of [
    ["minecraft:iron_golem", 1.75, true], ["minecraft:iron_golem", -1.75, true], ["minecraft:iron_golem", 1.9, false],
    ["minecraft:warden", 1.5, true], ["minecraft:warden", 1.65, false],
  ]) {
    const world = drivenAt(typeId, { x: 0.5 + side, z: 4.5 }, 0.25);
    world.driveIntoMob();
    const hitAt = world.truck.location.z;
    world.run(20);
    const moved = world.truck.location.z - hitAt;
    assert.equal(moved < 0.1, holds, `${typeId} ${side} to the side: the truck moved ${moved.toFixed(2)} blocks in 20 ticks`);
  }
});

test("on ice a bump does not slide a held truck; with the free gear it drives off", () => {
  const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1, { ground: "minecraft:ice" });
  world.driveIntoMob();
  const held = world.truck.location.z;
  world.truck.velocity = { x: 0.05, y: 0, z: -0.05 };
  world.run(60);
  assert.equal(world.mob.damage.length, 1, "one hit only");
  assert.ok(Math.abs(world.truck.location.z - held) < 0.1, `slid ${(world.truck.location.z - held).toFixed(2)} blocks`);
  world.keys.forward = -1;
  world.run(20);
  assert.ok(held - world.truck.location.z > 3, "S drives away");
});

test("from the hold S backs the truck away unhurt by the mob, and the run-up then rams it", () => {
  const world = drivenAt("minecraft:warden", { z: 4.5 }, 1);
  world.driveIntoMob();
  const held = world.truck.location.z;
  world.keys.forward = -1;
  world.run(20);
  assert.ok(held - world.truck.location.z > 3, `S moved the truck back ${(held - world.truck.location.z).toFixed(2)} blocks`);
  assert.equal(world.mob.damage.length, 1, "backing away does not hit the mob again");

  world.keys.forward = 1;
  world.run(60, () => world.mob.damage.length > 1);
  assert.ok(world.mob.damage[1]?.amount >= HEAVY_RAM_MIN_DAMAGE, "the run-up rams the mob");
  const rammedAt = world.truck.location.z;
  world.run(20);
  assert.ok(world.truck.location.z - rammedAt > 5, "a ramming truck is not held");
});

// Every way the mob stops being in the truck's way, applied to a truck held with W down.
const RELEASES = {
  "dies (its body stays for the death animation)": (mob) => {
    mob.getComponent = (id) => (id === "minecraft:health" ? { currentValue: 0 } : undefined);
  },
  "is removed": (mob, world) => {
    world.dimension.entities.splice(world.dimension.entities.indexOf(mob), 1);
    mob.isValid = false;
    for (const property of ["location", "dimension", "typeId"]) {
      Object.defineProperty(mob, property, { get() { throw new Error("entity is invalid"); } });
    }
  },
  "goes stale while it still reads valid": (mob) => {
    Object.defineProperty(mob, "location", { get() { throw new Error("entity is invalid"); } });
  },
  "steps aside": (mob, world) => {
    mob.location.x = world.truck.location.x + 2;
  },
  "walks off ahead": (mob) => {
    mob.location.z += 10;
  },
  "leaves for another dimension": (mob, world) => {
    world.dimension.entities.splice(world.dimension.entities.indexOf(mob), 1);
    mob.dimension = { id: "minecraft:nether" };
  },
};
for (const [how, release] of Object.entries(RELEASES)) {
  test(`the hold ends when the mob ${how}`, () => {
    const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1);
    world.driveIntoHold();
    const held = world.truck.location.z;
    release(world.mob, world);
    world.run(12);
    assert.ok(world.truck.location.z - held > 1, `W moved the truck ${(world.truck.location.z - held).toFixed(2)} blocks`);
  });
}

test("the hold ends when the truck is moved clear of the mob", () => {
  const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1);
  world.driveIntoHold();
  world.truck.moveTo({ x: world.truck.location.x + 6 });
  const held = world.truck.location.z;
  world.run(12);
  assert.ok(world.truck.location.z - held > 1, `W moved the truck ${(world.truck.location.z - held).toFixed(2)} blocks`);
});

test("the halt takes the truck's driving speed with it, on the tick of the hit", () => {
  const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1);
  world.run(60, () => world.mob.damage.length > 0);
  assert.equal(world.truck.cleared, 1, "halted");
  assert.equal(world.state.driving.speed, 0);
});

test("S backs away from a mob that closed in on the held truck, without a halt or a second hit", () => {
  const world = drivenAt("minecraft:iron_golem", { z: 4.5 }, 1);
  world.driveIntoMob();
  world.mob.location.z = world.truck.location.z + 2;
  const held = world.truck.location.z;
  world.keys.forward = -1;
  world.run(20);
  assert.ok(held - world.truck.location.z > 3, `S moved the truck back ${(held - world.truck.location.z).toFixed(2)} blocks`);
  assert.equal(world.mob.damage.length, 1, "no second hit");
  assert.equal(world.truck.cleared, 1, "no second halt");
});

test("a heavy mob beside or behind the truck neither halts nor holds it", () => {
  for (const [where, mobAt] of Object.entries({ beside: { x: 2.3 }, "beside the hood": { x: 2.3, z: 1.8 }, behind: { z: -2 } })) {
    const world = drivenAt("minecraft:iron_golem", mobAt, 1);
    world.run(12);
    assert.ok(world.mob.damage.length > 0, `${where}: the truck never hit the mob`);
    assert.ok(world.mob.damage[0].amount <= calculateTrampleDamage(HEAVY_RAM_SPEED), `${where}: not a low-speed hit`);
    assert.equal(world.truck.cleared, 0, `${where}: halted`);
    assert.ok(world.truck.location.z - 0.5 > 2, `${where}: W moved the truck ${(world.truck.location.z - 0.5).toFixed(2)} blocks`);
  }
});

test("backing into a heavy mob holds reverse and leaves W free, whichever way the truck faces", () => {
  for (const [yaw, mobAt, axis, nose] of [[0, { z: -3.5 }, "z", 1], [90, { x: 4.5 }, "x", -1]]) {
    const world = drivenAt("minecraft:warden", mobAt, -1, { yaw });
    world.driveIntoMob();
    const held = world.truck.location[axis];
    world.run(40);
    assert.ok(Math.abs(world.truck.location[axis] - held) < 0.1, `yaw ${yaw}: S is refused`);
    assert.equal(world.state.driving.speed, 0);
    assert.equal(world.mob.damage.length, 1, `yaw ${yaw}: one hit only`);
    world.keys.forward = 1;
    world.run(12);
    assert.ok((world.truck.location[axis] - held) * nose > 1, `yaw ${yaw}: W drives away`);
  }
});

test("a truck knocked sideways into a heavy mob still drives off along its own heading", () => {
  for (const forward of [1, -1]) {
    const world = drivenAt("minecraft:iron_golem", { x: 3.6 }, 0);
    world.truck.velocity = { x: 0.4, y: 0, z: 0 };
    world.driveIntoMob();
    world.keys.forward = forward;
    world.run(12);
    assert.ok((world.truck.location.z - 0.5) * forward > 1, `input ${forward} moved the truck ${(world.truck.location.z - 0.5).toFixed(2)}`);
  }
});

test("a truck held by two heavy mobs stays held until both are out of the way", () => {
  const world = drivenAt("minecraft:iron_golem", { x: -0.3, z: 4.5 }, 1);
  const second = createFakeEntity({ typeId: "minecraft:warden", location: { x: 1.3, y: GROUND_Y, z: 4.5 } });
  world.dimension.entities.push(second);
  world.driveIntoMob();
  world.mob.location.x += 20;
  const held = world.truck.location.z;
  world.run(12);
  assert.ok(Math.abs(world.truck.location.z - held) < 0.1, "the second mob still holds the truck");
  assert.equal(second.damage.length, 1);
  second.location.x += 20;
  world.run(12);
  assert.ok(world.truck.location.z - held > 1, "free once both are gone");
});

test("lava shields riders from burning and ignites mobs trampled after leaving it", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], isOnGround: false });
  world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:lava");
  world.step();
  assert.equal(driver.extinguished, 1, "riders are extinguished while in lava");

  world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:air");
  const zombie = createFakeEntity({ location: { x: 0.5, y: GROUND_Y, z: 3 } });
  world.dimension.entities.push(zombie);
  world.step(() => world.truck.moveTo({}, { velocity: { z: 0.5 }, isOnGround: true }));
  assert.equal(zombie.fire.length, 1, "Molten Tire Trample sets the mob on fire");
});

test("wood demolition needs momentum over 0.25 blocks/tick; foliage shears at any speed with a driver", () => {
  const run = (speed, riders) => {
    const world = scene({ riders });
    world.dimension.setBlock(0, GROUND_Y, 2, "minecraft:oak_planks");
    world.dimension.setBlock(0, GROUND_Y + 3, 2, "minecraft:oak_planks"); // above the 3-block wood band
    world.dimension.setBlock(1, GROUND_Y + 1, 1, "minecraft:oak_leaves");
    world.step(() => world.truck.moveTo({}, { velocity: { z: speed } }));
    return world.dimension;
  };
  const slow = run(0.2, [createFakePlayer()]);
  assert.equal(slow.commands.length, 0, "0.2 blocks/tick does not break wood");
  assert.equal(slow.typeAt(1, GROUND_Y + 1, 1), "minecraft:air", "foliage shears while slow");

  const fast = run(0.3, [createFakePlayer()]);
  assert.deepEqual(fast.commands, [`setblock 0 ${GROUND_Y} 2 air destroy`], "wood breaks with survival drops");
  assert.equal(fast.typeAt(0, GROUND_Y + 3, 2), "minecraft:oak_planks");

  const empty = run(0.2, []);
  assert.equal(empty.typeAt(1, GROUND_Y + 1, 1), "minecraft:oak_leaves", "no shearing without a driver");
});

// A truck at top speed on a floor of `road` blocks at its own layer, with a few blocks set ahead of it (z 2).
function driveOnRoad(road, restY, ahead = {}) {
  const world = scene({ truckAt: { x: 0.5, y: restY, z: 0.5 } });
  world.dimension.fillLayer(GROUND_Y, road);
  for (const [x, typeId] of Object.entries(ahead)) world.dimension.setBlock(+x, GROUND_Y, 2, typeId);
  world.step(() => world.truck.moveTo({}, { velocity: { z: 1.1 } }));
  return { broken: world.dimension.commands.filter((c) => c.startsWith("setblock")).length, world };
}

test("the slab or trapdoor surface the truck drives on is not in front of it and stays", () => {
  assert.equal(driveOnRoad("minecraft:oak_slab", GROUND_Y + 0.5).broken, 0, "oak slab road");
  assert.equal(driveOnRoad("minecraft:trapdoor", GROUND_Y + 0.1825).broken, 0, "closed trapdoor road");
});

test("wood that rises above the surface breaks, even from the surface's own layer", () => {
  const onSlabs = driveOnRoad("minecraft:oak_slab", GROUND_Y + 0.5, {
    "-1": "minecraft:oak_planks", 0: "minecraft:oak_fence", 1: "minecraft:oak_stairs",
  });
  for (const x of [-1, 0, 1]) assert.equal(onSlabs.world.dimension.typeAt(x, GROUND_Y, 2), "minecraft:air", `block at x ${x}`);
  assert.equal(onSlabs.broken, 3);
  const onCarpet = driveOnRoad("minecraft:white_carpet", GROUND_Y + 0.0625, {
    "-1": "minecraft:oak_planks", 0: "minecraft:oak_fence", 1: "minecraft:oak_slab",
  });
  assert.equal(onCarpet.broken, 3, "on carpet a slab stands in the way too");
  assert.equal(driveOnRoad("minecraft:air", GROUND_Y, { 0: "minecraft:oak_slab" }).broken, 1, "and on full-height ground");
});

// getRiders() can hold an empty slot for a rider this script runtime cannot see (a simulated player
// spawned by another pack). The slot is still a seat: the rider after it is not promoted to driver.
test("an empty rider slot neither stops the tick nor promotes the passenger to driver", () => {
  const passenger = createFakePlayer({ id: "passenger" });
  const world = scene({ riders: [passenger], driverInput: fixedInput({ forward: 1 }) });
  world.truck.seated.unshift(undefined);
  for (let i = 0; i < 5; i++) world.step();
  assert.deepEqual(world.state.riders, ["passenger"], "only riders the runtime can see are tracked");
  assert.deepEqual(world.truck.impulses, [], "nobody this runtime can read is driving");
});

test("a drop with an empty rider slot runs its landing lifecycle", () => {
  const rider = createFakePlayer({ id: "rider" });
  const world = scene({ riders: [rider] });
  world.truck.seated.unshift(undefined);
  dropFrom(world, GROUND_Y + 4);
  world.step();
  assert.ok(world.truck.seated.includes(rider), "the seen rider is still seated after landing");
  assert.equal(world.input.protectedRiders.has("rider"), true, "and protected through the landing window");
});

test("pitch follows a drop from the tick the drop is first seen", () => {
  const world = scene();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 10 }, { velocity: { y: 0 }, isOnGround: false }));
  assert.equal(world.truck.properties["blake:pitch_angle"], 0, "hanging still, out of the axles' reach");
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 9.5 }, { velocity: { y: -0.5 }, isOnGround: false }));
  assert.ok(world.truck.properties["blake:pitch_angle"] < 0, "nose down on the first falling tick, not one later");
});

// The driven velocity is divided by what the engine's drag keeps, so the truck covers its speed: on land
// that is the ground block under the truck (groundRetention), in the air AIR_DRAG_RETENTION.
test("on land the push makes up for the friction of the block under the truck", () => {
  for (const ground of ["minecraft:stone", "minecraft:ice"]) {
    const world = scene({ riders: [createFakePlayer({ id: "driver" })], driverInput: fixedInput({ forward: 1 }) });
    world.dimension.fillLayer(GROUND_Y - 1, ground);
    world.step();
    assert.equal(world.truck.impulses.length, 1, ground);
    assert.equal(world.truck.impulses[0].z, DRIVING.acceleration / groundRetention(ground), ground);
  }
  assert.notEqual(groundRetention("minecraft:stone"), groundRetention("minecraft:ice"), "the two grounds tell the reads apart");
});

test("lifted clear of the water by a Shoreline Step-Up, the push makes up for air drag", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], truckAt: { x: 0.5, y: GROUND_Y + 0.6, z: 0.5 }, isOnGround: false,
    driverInput: fixedInput({ forward: 1 }) });
  world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:water");
  // A bank 1 above the water surface, 1.5 blocks ahead: the lift starts on the first tick.
  for (const x of [-1, 0, 1]) for (const y of [GROUND_Y, GROUND_Y + 1]) world.dimension.setBlock(x, y, 2, "minecraft:dirt");
  world.step();
  assert.equal(world.truck.impulses[0].z, DRIVING.acceleration / LIQUID_DRAG_RETENTION.water, "afloat: water drag");
  const seen = world.truck.impulses.length;
  // Risen out of the water block, still short of the bank top, not on the ground.
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 1.2 }, { velocity: { y: 0.5 }, isOnGround: false }));
  const push = world.truck.impulses.slice(seen).find((impulse) => impulse.y === 0);
  assert.equal(push.z, (2 * DRIVING.acceleration) / AIR_DRAG_RETENTION);
});

test("a truck held still by a wall drives on from the motion it actually made, except afloat", () => {
  // From rest, W adds DRIVING.acceleration a tick; once the commanded speed beats the 0 blocks/tick
  // actually moved by more than DRIVING.blockedTolerance, driving restarts from the measured 0.
  const blockedAfter = Math.floor(DRIVING.blockedTolerance / DRIVING.acceleration) + 1;
  const world = scene({ riders: [createFakePlayer({ id: "driver" })], driverInput: fixedInput({ forward: 1 }) });
  for (let i = 0; i <= blockedAfter; i++) world.step();
  const stone = groundRetention("minecraft:stone");
  const commanded = world.truck.impulses.map((impulse) => +(impulse.z * stone).toFixed(9));
  assert.equal(commanded[blockedAfter - 1], +(blockedAfter * DRIVING.acceleration).toFixed(9), `${commanded}`);
  assert.equal(world.truck.impulses[blockedAfter].z, DRIVING.acceleration / stone, "the wall reset the speed to what was measured");

  // Afloat, a bank is Shoreline Step-Up's to climb: the same stall keeps the commanded speed.
  const afloat = scene({ riders: [createFakePlayer({ id: "driver" })], isOnGround: false, driverInput: fixedInput({ forward: 1 }) });
  afloat.dimension.setBlock(0, GROUND_Y, 0, "minecraft:water");
  for (let i = 0; i <= blockedAfter; i++) afloat.step();
  const floating = +(afloat.truck.impulses[blockedAfter].z * LIQUID_DRAG_RETENTION.water).toFixed(9);
  assert.equal(floating, +((blockedAfter + 1) * DRIVING.acceleration).toFixed(9));
});

test("on a slope the pitch settles at the angle between the front and rear axles' ground", () => {
  // One block of rise between the axles, which sit AXLE_OFFSET ahead of and behind the middle.
  const settled = Math.round(Math.atan2(1, PITCH_AXLE_SPAN) * 180 / Math.PI);
  for (const [raisedZ, sign] of [[1, 1], [-1, -1]]) {
    const world = scene();
    for (const x of [-1, 0, 1]) world.dimension.setBlock(x, GROUND_Y, raisedZ, "minecraft:stone");
    for (let i = 0; i < 30; i++) world.step();
    assert.equal(world.truck.properties["blake:pitch_angle"], sign * settled, sign > 0 ? "nose up a rise" : "nose down a dip");
  }
});

// Where a parked truck's pitch settles with one block type in the row under its front axle (z 1), on a flat world.
function pitchOver(typeId, { states, rear = false, restY = GROUND_Y } = {}) {
  const world = scene({ truckAt: { x: 0.5, y: restY, z: 0.5 } });
  for (let x = -3; x <= 3; x++) world.dimension.setBlock(x, GROUND_Y, rear ? -1 : 1, typeId, states);
  for (let i = 0; i < 40; i++) world.step();
  return world.truck.properties["blake:pitch_angle"];
}

test("plants, torches, rails and carpets under an axle do not tilt a truck on flat ground", () => {
  for (const typeId of ["short_grass", "poppy", "torch", "rail", "white_carpet"]) {
    assert.equal(pitchOver("minecraft:" + typeId), 0, `${typeId} under the front axle`);
    assert.equal(pitchOver("minecraft:" + typeId, { rear: true }), 0, `${typeId} under the rear axle`);
  }
});

test("a partial block under an axle tilts the truck by its real height", () => {
  assert.equal(pitchOver("minecraft:tuff_slab", { restY: GROUND_Y + 0.5 }), 13, "a slab: atan(0.5 / 2.25)");
  assert.equal(pitchOver("minecraft:tuff_slab", { restY: GROUND_Y + 0.5, rear: true }), -13);
  // The truck rests on snow at 1/8 block per layer above the first (run 5ec988bb).
  assert.equal(pitchOver("minecraft:snow_layer", { states: { height: 0 } }), 0, "one layer holds nothing up");
  assert.equal(pitchOver("minecraft:snow_layer", { states: { height: 4 }, restY: GROUND_Y + 0.5 }), 13, "five layers");
  assert.equal(pitchOver("minecraft:stone", { restY: GROUND_Y + 1 }), 24, "a full block: atan(1 / 2.25)");
  assert.equal(pitchOver("minecraft:scaffolding", { restY: GROUND_Y + 1 }), 24, "scaffolding holds the truck up");
});

test("a ceiling just above the truck is not read as ground", () => {
  const world = scene();
  for (let x = -3; x <= 3; x++) for (let z = 1; z <= 6; z++) world.dimension.setBlock(x, GROUND_Y + 2, z, "minecraft:stone");
  for (let i = 0; i < 40; i++) world.step();
  assert.equal(world.truck.properties["blake:pitch_angle"], 0);
});

test("with one axle over water level with the ground, a truck on the shore stays level", () => {
  const world = scene();
  for (let x = -3; x <= 3; x++) {
    for (const y of [GROUND_Y - 1, GROUND_Y - 2]) world.dimension.setBlock(x, y, 1, "minecraft:water");
  }
  for (let i = 0; i < 40; i++) world.step();
  assert.equal(world.truck.properties["blake:pitch_angle"], 0);
});

test("a rider in seat 0 drives and a rider in seat 1 does not", () => {
  const push = (pressing) => {
    const riders = [createFakePlayer({ id: "driver" }), createFakePlayer({ id: "passenger" })];
    const world = scene({ riders, driverInput: {
      movement: (player) => ({ x: 0, y: player.id === pressing ? 1 : 0 }),
      handbrake: () => false,
    } });
    world.step();
    return world.truck.impulses;
  };
  assert.deepEqual(push("passenger"), [], "the Passenger Seat has no throttle");
  assert.equal(push("driver")[0].z, DRIVING.acceleration / groundRetention("minecraft:stone"));
});

test("Molten Tire Trample lasts MOLTEN_TIRE_TICKS after the truck leaves lava", () => {
  const world = scene({ isOnGround: false });
  world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:lava");
  const inLava = world.step();
  world.dimension.setBlock(0, GROUND_Y, 0, "minecraft:air");
  while (world.tick < inLava + MOLTEN_TIRE_TICKS - 2) world.step();
  const tramples = [];
  for (const age of [MOLTEN_TIRE_TICKS - 1, MOLTEN_TIRE_TICKS]) {
    const zombie = createFakeEntity({ location: { x: 0.5, y: GROUND_Y, z: 3 } });
    world.dimension.entities.push(zombie);
    world.step(() => world.truck.moveTo({}, { velocity: { z: 0.5 }, isOnGround: true }));
    assert.equal(world.tick, inLava + age);
    tramples.push({ age, hit: zombie.damage.length, burning: zombie.fire.length });
  }
  assert.deepEqual(tramples, [
    { age: MOLTEN_TIRE_TICKS - 1, hit: 1, burning: 1 },
    { age: MOLTEN_TIRE_TICKS, hit: 1, burning: 0 },
  ]);
});

test("falling while moving forward, the nose follows the flight path", () => {
  // 0.3 down and 0.6 forward a tick: the path's angle, not the steeper vertical-only tilt (0.3 x 30).
  const world = scene();
  world.step(() => world.truck.moveTo({ y: GROUND_Y + 20 }, { velocity: { y: 0 }, isOnGround: false }));
  for (let i = 1; i <= 20; i++) {
    world.step(() => world.truck.moveTo({ y: GROUND_Y + 20 - 0.3 * i, z: 0.5 + 0.6 * i },
      { velocity: { y: -0.3, z: 0.6 }, isOnGround: false }));
  }
  assert.equal(world.truck.properties["blake:pitch_angle"], Math.round(Math.atan2(-0.3, 0.6) * 180 / Math.PI));
});

test("the truck owns its yaw and shows steering and pitch on its properties", () => {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], driverInput: fixedInput({ strafe: 1 }) });
  world.step();
  assert.equal(world.truck.properties["blake:steer_angle"], -DRIVING.steerRate, "A turns the wheels left");
  assert.equal(world.truck.properties["blake:pitch_angle"], 0, "level on flat ground");
  world.step(() => { world.truck.rotation = { x: 0, y: 90 }; }); // a yaw the engine left on the truck
  assert.deepEqual(world.truck.rotation, { x: 0, y: 0 }, "a parked truck does not spin");
});

// The wheel speed the client is sent, in degrees a tick: one turn of the 12.5 px tire covers 4.9 blocks, capped at 36
// (#56). The fake engine moves the truck exactly as far as it is driven, along its yaw unless `towards` says otherwise,
// unless `held` keeps it in place.
function wheelsWhile({ controls, speed = 0, ticks = 1, held = false, isOnGround = true, liquid, yaw = 0, towards = yaw }) {
  const driver = createFakePlayer({ id: "driver" });
  const world = scene({ riders: [driver], isOnGround, driverInput: fixedInput(controls) });
  world.truck.rotation = { x: 0, y: yaw };
  const [x, z] = [-Math.sin(towards * Math.PI / 180), Math.cos(towards * Math.PI / 180)];
  if (liquid) world.dimension.fillLayer(GROUND_Y, liquid, 0, 0, 12);
  world.step();
  world.state.driving = { ...world.state.driving, speed };
  for (let i = 0; i < ticks; i++) {
    const { speed: v } = world.state.driving;
    const at = world.truck.location;
    world.step(() => held || world.truck.moveTo({ x: at.x + v * x, z: at.z + v * z }, { velocity: { x: v * x, z: v * z } }));
  }
  const { "blake:wheel_speed": rolls, "blake:wheels_locked": locked } = world.truck.properties;
  return { rolls, locked };
}

test("the wheels turn with the truck: forward, in reverse, no faster than the cap, and not at rest", () => {
  // 0.2 blocks a tick is 14.7 degrees; top speed (1.1) would be 81.
  const { rolls } = wheelsWhile({ controls: { forward: 0.2 / DRIVING.topSpeed }, speed: 0.2 });
  assert.equal(rolls, 15);
  assert.deepEqual(wheelsWhile({ controls: { forward: 1 }, speed: DRIVING.topSpeed }), { rolls: 36, locked: false });
  assert.deepEqual(wheelsWhile({ controls: { forward: -1 }, speed: -0.37 }), { rolls: -27, locked: false });
  assert.deepEqual(wheelsWhile({ controls: {} }), { rolls: 0, locked: false });
});

test("the wheels turn the same way whichever way the truck faces", () => {
  for (const yaw of [0, 90, 180, -90, 45]) {
    assert.equal(wheelsWhile({ controls: { forward: 1 }, speed: 0.4, yaw }).rolls, 29, `forward, yaw ${yaw}`);
    assert.equal(wheelsWhile({ controls: { forward: -1 }, speed: -0.37, yaw }).rolls, -27, `reverse, yaw ${yaw}`);
  }
});

test("sliding sideways does not turn the wheels", () => {
  assert.equal(wheelsWhile({ controls: { handbrake: true }, speed: 0.5, towards: 90 }).rolls, 0);
});

test("Space at speed locks the rear wheels while the truck still rolls", () => {
  const { rolls, locked } = wheelsWhile({ controls: { handbrake: true }, speed: DRIVING.topSpeed });
  assert.equal(locked, true);
  assert.equal(rolls, 36);
  assert.equal(wheelsWhile({ controls: { handbrake: true }, speed: 0.5, isOnGround: false, liquid: "minecraft:water" }).locked, true, "afloat too");
});

test("in the air Space locks nothing, as it brakes nothing", () => {
  assert.equal(wheelsWhile({ controls: { handbrake: true }, speed: 0.5, isOnGround: false }).locked, false);
});

test("against a wall or a bank the wheels rest with the truck, W held or not", () => {
  assert.equal(wheelsWhile({ controls: { forward: 1 }, ticks: 20, held: true }).rolls, 0);
  assert.equal(wheelsWhile({ controls: { forward: 1 }, ticks: 20, held: true, isOnGround: false, liquid: "minecraft:water" }).rolls, 0);
});

import { Difficulty, Direction, EnchantmentType, GameMode, ItemStack, system, world, EntityDamageCause } from "@minecraft/server";
import { DRIVING, groundRetention, headingVector } from "../driving.js";
import { findDryLanding } from "../amphibious.js";
import { calculateTrampleDamage, HEAVY_RAM_MIN_DAMAGE, HEAVY_RAM_SPEED, HIT_COOLDOWN_TICKS, isInContactPerimeter } from "../contact.js";
import { PITCH_AXLE_SPAN, TRUCK_WIDTH } from "../geometry.js";
import { WOOD_MOMENTUM_THRESHOLD } from "../demolition.js";
import { DURABILITY, DURABILITY_PROPERTY } from "../durability.js";
import { CRUSH_STOMP_RADIUS } from "../landing.js";
import {
  board, drive, fill, health, holdMovement, horizontal, park, resetArena, riders, spawnTruck, wait,
} from "./arena.js";

// Mechanic scenarios for Scenario Runs. Each takes { dimension, origin, driver, run, spawnPlayer }
// and resolves to a list of passed checks or throws with the failed expectation.
// Spec-defining outcomes are hard-coded here; anything unexpected is reported, never loosened.

const GROUND_Y = -60;            // walking surface of the flat starter (grass top at -61)
const PLAYER_MAX_HEALTH = 20;
const TRUCK_MAX_HEALTH = DURABILITY;
const PITCH_TOLERANCE = 5;       // degrees, agreed in #33
const PITCH_CLAMP = 35;          // degrees, ADR-0014
const PITCH_MAX_STEP = 15;       // degrees per tick: 0.2 smoothing of a full 70 degree swing, rounded up
const degrees = radians => radians * 180 / Math.PI;
// The Sixteen-Color Palette (CONTEXT.md); a color's position is its blake:color value.
const PALETTE = [
  "red", "blue", "green", "yellow", "black", "white", "orange", "magenta",
  "light_blue", "lime", "pink", "gray", "light_gray", "cyan", "purple", "brown",
];

// Accepted settled pitch on a stair ramp. Stairs are not a smooth slope: when one stair is
// longer than the sample span, the samples straddle a single step for part of each stair and
// read atan(rise / span) rather than the nominal angle. Both readings are correct (user, #38).
function pitchBand(rise, run_) {
  const readings = [degrees(Math.atan2(rise, run_))];
  if (run_ >= PITCH_AXLE_SPAN) readings.push(degrees(Math.atan2(rise, PITCH_AXLE_SPAN)));
  const low = Math.min(PITCH_CLAMP, Math.min(...readings)) - PITCH_TOLERANCE;
  const high = Math.min(PITCH_CLAMP, Math.max(...readings)) + PITCH_TOLERANCE;
  return { low, high };
}

const at = (origin, dx, dz, y = GROUND_Y) => ({ x: origin.x + dx, y, z: origin.z + dz });

// A 3-deep liquid pool flush with the ground (z 6..40), then a stone bank bankHeight blocks
// above the surface (z 41..79; none at 0).
function buildShore(dimension, origin, liquid, bankHeight) {
  fill(dimension, at(origin, -5, 6, GROUND_Y - 3), at(origin, 5, 40, GROUND_Y - 1), liquid);
  if (bankHeight > 0) fill(dimension, at(origin, -5, 41, GROUND_Y), at(origin, 5, 79, GROUND_Y + bankHeight - 1), "stone");
}

// Record every hurt event caused by a truck while fn runs, with where the target and the truck
// were when it was hit.
async function recordTruckHits(fn) {
  const hits = [];
  const listener = world.afterEvents.entityHurt.subscribe(event => {
    const truck = event.damageSource.damagingEntity;
    if (truck?.typeId === "blake:monster_truck") {
      const target = event.hurtEntity;
      hits.push({
        target, typeId: target.typeId, damage: event.damage, cause: event.damageSource.cause,
        at: { ...target.location }, truckAt: { ...truck.location }, tick: system.currentTick,
      });
    }
  });
  try {
    await fn(hits);
  } finally {
    world.afterEvents.entityHurt.unsubscribe(listener);
  }
  return hits;
}

// One authoritative Tire Trample damage path: no target is hit twice by the same truck inside
// the hit cooldown (a second damage source would land in the same contact).
function assertNoDuplicateHits(hits, label) {
  for (const [i, hit] of hits.entries()) {
    const twin = hits.slice(i + 1).find(other => other.target.id === hit.target.id && other.tick - hit.tick < HIT_COOLDOWN_TICKS);
    if (twin) {
      throw new Error(`${label}: ${hit.typeId} hit twice within ${HIT_COOLDOWN_TICKS} ticks: ` +
        JSON.stringify([hit, twin].map(h => [h.tick, h.cause, h.damage])));
    }
  }
}

// Bystanders that Crush Stomp and Tire Trample must spare: another player (spawned once per
// scenario and parked until placed) and a wolf tamed to that player. The owner stands near the
// wolf: a tamed wolf teleports to an owner far away, which would carry it off the test spot.
function tamedWolf(dimension, owner, location) {
  const wolf = dimension.spawnEntity("minecraft:wolf", location);
  if (!wolf.getComponent("minecraft:tameable")?.tame(owner)) throw new Error("Could not tame the wolf to " + owner.name);
  // Slowness keeps the wolf from following its owner out of place.
  wolf.addEffect("slowness", 400, { amplifier: 255, showParticles: false });
  return wolf;
}

// Truck-sourced hits on, and health lost by, each bystander; empty when all were spared.
function bystanderHarm(hits, bystanders) {
  const harm = [];
  for (const { label, entity, before } of bystanders) {
    const taken = hits.filter(hit => hit.target.id === entity.id);
    const now = entity.isValid ? health(entity) : "gone";
    if (taken.length || now !== before) harm.push(`${label}: ${JSON.stringify(taken.map(h => [h.cause, h.damage]))} health ${before} -> ${now}`);
  }
  return harm;
}

// Deliberate exit: Sneak. A Simulated Driver sends no key presses, and setting isSneaking does
// not dismount it, so the sneaking rider is ejected; the add-on reads isSneaking to tell a
// deliberate exit from an engine detachment. The caller resets isSneaking.
async function sneakOut(truck, player) {
  player.isSneaking = true;
  await wait(1);
  const engineDismount = !riders(truck).some(rider => rider?.id === player.id);
  if (!engineDismount) truck.getComponent("minecraft:rideable").ejectRider(player);
  await wait(1);
  if (riders(truck).some(rider => rider?.id === player.id)) throw new Error(`${player.name} did not leave the truck`);
  return `${player.name} ${engineDismount ? "dismounted by sneaking" : "ejected while sneaking (sneak alone did not dismount)"}`;
}

async function smoke({ dimension, origin, driver, run }) {
  if (!driver.isValid) throw new Error("Simulated Driver did not join");
  const truck = spawnTruck(dimension, run, at(origin, 4, 0));
  await wait(10);
  if (!truck.isValid || truck.typeId !== run.entity_id) throw new Error("Truck did not spawn");
  if (truck.getComponent("minecraft:rideable")?.seatCount !== 2) throw new Error("Truck must have two seats");
  return ["simulated driver joined", "spawned " + truck.typeId + " with two seats"];
}

async function seats({ dimension, origin, driver, run, spawnPlayer }) {
  const truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  const passenger = spawnPlayer("SimulatedPassenger");
  await wait(10);
  await board(passenger, truck, 1);
  const parked = truck.location;
  // Full forward input from the Passenger Seat must not drive the truck.
  await holdMovement(passenger, { x: 0, y: 1 }, 30);
  const passengerMoved = horizontal(truck.location, parked);
  if (passengerMoved > 0.5) throw new Error(`Passenger Seat steered the truck ${passengerMoved.toFixed(2)} blocks`);
  const before = truck.location;
  await drive(driver, 20);
  const driverMoved = horizontal(truck.location, before);
  if (driverMoved < 5) throw new Error(`Driver Seat input moved the truck only ${driverMoved.toFixed(2)} blocks`);
  return ["driver took seat 0 and passenger seat 1 by interaction",
    `passenger input moved the truck ${passengerMoved.toFixed(2)} blocks (no steering authority)`,
    `driver input moved the truck ${driverMoved.toFixed(1)} blocks in 20 ticks`];
}

async function auto_step({ dimension, origin, driver, run }) {
  const checks = [];
  // Two-block ledge: climbed while driven, without jump input.
  fill(dimension, at(origin, -3, 10), at(origin, 3, 30, GROUND_Y + 1), "stone");
  let truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  let topY = truck.location.y;
  await drive(driver, 40, { onTick: () => { topY = Math.max(topY, truck.location.y); return truck.location.z > origin.z + 16; } });
  if (truck.location.z < origin.z + 12 || topY < GROUND_Y + 2 - 0.1) {
    throw new Error(`Controlled Auto-Step failed on a 2-block ledge: z=${(truck.location.z - origin.z).toFixed(1)} y=${topY.toFixed(2)}`);
  }
  if (topY - GROUND_Y > 2.5) {
    throw new Error(`Controlled Auto-Step launched the truck to +${(topY - GROUND_Y).toFixed(2)} on a 2-block ledge (launched instead of stepping up)`);
  }
  checks.push(`climbed a 2-block ledge while driven (reached +${(topY - GROUND_Y).toFixed(2)})`);
  truck.remove();
  park(driver, origin);
  await wait(5);
  // Three-block wall: beyond Controlled Auto-Step, so driving must not clear it.
  resetArena(dimension, origin);
  fill(dimension, at(origin, -3, 10), at(origin, 3, 10, GROUND_Y + 2), "stone");
  truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  // The wall's face is 9.5 blocks out; the 2.25-wide collision box meets it with its middle at +8.375.
  let pushed = 0;
  await drive(driver, 40, {
    onTick: () => {
      if (truck.location.z - origin.z > 8) pushed++;
      return false;
    },
  });
  if (truck.location.z > origin.z + 10) throw new Error("Truck drove over a 3-block wall");
  if (pushed < 15) throw new Error(`3-block wall: truck never drove up against it (pushed ${pushed} ticks, z=${(truck.location.z - origin.z).toFixed(1)})`);
  checks.push(`a 3-block wall stops the truck: driven into it for ${pushed} ticks, not climbed`);
  return checks;
}

const yawOf = truck => truck.getRotation().y;

// Signed angle (degrees) from the truck's heading to the direction it actually moved.
function slipAngle(truck, from) {
  const move = { x: truck.location.x - from.x, z: truck.location.z - from.z };
  if (Math.hypot(move.x, move.z) < 0.05) return 0;
  const head = headingVector(yawOf(truck));
  return Math.atan2(head.x * move.z - head.z * move.x, head.x * move.x + head.z * move.z) * 180 / Math.PI;
}

// Per-tick rider retention (#32): the driver must stay in the truck's rider list, keep its
// riding link, and stay at its seat offset on every tick.
function retentionTracker(truck, driver) {
  const offset = () => ({
    x: driver.location.x - truck.location.x,
    y: driver.location.y - truck.location.y,
    z: driver.location.z - truck.location.z,
  });
  const seat = offset();
  const lost = [];
  let maxDrift = 0;
  return {
    sample(tick) {
      const listed = riders(truck)[0]?.id === driver.id;
      const linked = driver.getComponent("minecraft:riding")?.entityRidingOn?.id === truck.id;
      const now = offset();
      const drift = Math.hypot(now.x - seat.x, now.y - seat.y, now.z - seat.z);
      maxDrift = Math.max(maxDrift, drift);
      if (!listed || !linked) lost.push({ tick, listed, linked, y: +(truck.location.y - GROUND_Y).toFixed(2) });
    },
    verify(label) {
      if (lost.length) throw new Error(`${label}: driver detached on ${lost.length} ticks ${JSON.stringify(lost.slice(0, 8))}`);
      if (maxDrift > 1) throw new Error(`${label}: driver drifted ${maxDrift.toFixed(2)} blocks from the seat`);
      return `${label}: driver seated and linked every tick (max seat drift ${maxDrift.toFixed(2)} blocks)`;
    },
  };
}

async function steering({ dimension, origin, driver, run }) {
  const checks = [];
  // Parked: A turns the front wheels fully but the truck does not spin in place.
  let truck = spawnTruck(dimension, run, at(origin, 0, 4));
  await wait(10);
  await board(driver, truck, 0);
  await drive(driver, 15, { forward: 0, strafe: 1 });
  const parkedSteer = truck.getProperty("blake:steer_angle");
  if (parkedSteer !== -26) throw new Error("A did not turn the parked truck's wheels fully left: " + parkedSteer);
  if (Math.abs(yawOf(truck)) > 0.5) throw new Error("Parked truck spun in place: yaw " + yawOf(truck));
  await drive(driver, 10, { forward: 0 });
  if (truck.getProperty("blake:steer_angle") !== 0) throw new Error("Wheels did not spring back to center");
  checks.push("parked: A turns the wheels fully (-26), truck holds its heading, wheels re-center on release");

  // The mouse only moves the camera: turning the driver does not steer the truck.
  driver.setBodyRotation(90);
  const start = truck.location;
  await drive(driver, 20);
  if (Math.abs(yawOf(truck)) > 0.5) throw new Error("Driver look direction steered the truck: yaw " + yawOf(truck));
  if (truck.location.z - start.z < 5 || Math.abs(truck.location.x - start.x) > 0.5) {
    throw new Error(`Truck did not drive straight ahead: dx ${(truck.location.x - start.x).toFixed(2)} dz ${(truck.location.z - start.z).toFixed(2)}`);
  }
  checks.push("driver looking sideways: the truck keeps driving straight (mouse does not steer)");
  truck.remove();
  driver.setBodyRotation(0);

  // While driving, A turns left (toward +X when facing +Z) and D turns right.
  for (const [strafe, key] of [[1, "A"], [-1, "D"]]) {
    park(driver, origin);
    resetArena(dimension, origin);
    truck = spawnTruck(dimension, run, at(origin, 0, -4));
    await wait(10);
    await board(driver, truck, 0);
    await drive(driver, 20, { forward: 0.5 });
    const before = { ...truck.location, yaw: yawOf(truck) };
    await drive(driver, 20, { forward: 0.5, strafe });
    const turned = yawOf(truck) - before.yaw;
    const sideways = truck.location.x - before.x;
    const left = strafe > 0;
    if (left ? turned > -30 : turned < 30) throw new Error(`${key} turned the truck ${turned.toFixed(1)} degrees`);
    if (left ? sideways < 2 : sideways > -2) throw new Error(`${key} moved the truck ${sideways.toFixed(2)} blocks sideways`);
    checks.push(`${key} while driving turns ${left ? "left" : "right"}: yaw ${turned.toFixed(1)} degrees, ${sideways.toFixed(1)} blocks along X`);
    truck.remove();
  }
  return checks;
}

async function handbrake({ dimension, origin, driver, run }) {
  const checks = [];
  // Straight line: from cruising speed the handbrake stops the truck hard, without turning.
  let truck = spawnTruck(dimension, run, at(origin, 0, -4));
  await wait(10);
  await board(driver, truck, 0);
  let last = truck.location;
  let speed = 0;
  await drive(driver, 30, {
    onTick: () => {
      speed = horizontal(truck.location, last);
      last = truck.location;
      return false;
    },
  });
  if (speed < DRIVING.topSpeed / 2) throw new Error(`Truck was at ${speed.toFixed(2)} blocks/tick, not at speed, when the handbrake went on`);
  let stopTick;
  await drive(driver, 40, {
    forward: 0,
    handbrake: true,
    onTick: tick => {
      const moved = horizontal(truck.location, last);
      last = truck.location;
      if (stopTick === undefined && moved < 0.01) stopTick = tick;
      return false;
    },
  });
  if (stopTick === undefined || stopTick > 30) throw new Error("Handbrake did not stop the truck within 1.5 s");
  if (Math.abs(yawOf(truck)) > 0.5) throw new Error("Straight handbrake stop turned the truck: yaw " + yawOf(truck));
  checks.push(`straight handbrake stop from ${speed.toFixed(2)} blocks/tick in ${stopTick} ticks without turning`);
  const parkedAt = truck.location;
  await drive(driver, 20, { forward: 1, handbrake: true });
  if (horizontal(truck.location, parkedAt) > 0.1) throw new Error("Truck crept forward with the handbrake held");
  checks.push("handbrake held: W does not move a parked truck");
  truck.remove();

  // Drift: steering with the handbrake held at speed swings the rear out; release regains grip.
  park(driver, origin);
  resetArena(dimension, origin);
  truck = spawnTruck(dimension, run, at(origin, 0, -4));
  await wait(10);
  await board(driver, truck, 0);
  await drive(driver, 30);
  const tracker = retentionTracker(truck, driver);
  let maxSlip = 0;
  last = truck.location;
  const yawBefore = yawOf(truck);
  await drive(driver, 12, {
    forward: 1,
    strafe: -1,
    handbrake: true,
    onTick: tick => {
      tracker.sample(tick);
      maxSlip = Math.max(maxSlip, Math.abs(slipAngle(truck, last)));
      last = truck.location;
      return false;
    },
  });
  const driftTurn = yawOf(truck) - yawBefore;
  if (maxSlip < 10) throw new Error(`Handbrake turn did not slide: max slip ${maxSlip.toFixed(1)} degrees`);
  checks.push(`handbrake drift: truck turned ${driftTurn.toFixed(1)} degrees while sliding up to ${maxSlip.toFixed(1)} degrees off its heading`);
  let finalSlip = 0;
  await drive(driver, 12, {
    forward: 1,
    onTick: tick => {
      tracker.sample(12 + tick);
      finalSlip = slipAngle(truck, last);
      last = truck.location;
      return false;
    },
  });
  if (Math.abs(finalSlip) > 3) throw new Error(`Grip did not return after release: slip ${finalSlip.toFixed(1)} degrees`);
  checks.push(`grip regained within 0.6 s of release (slip ${finalSlip.toFixed(1)} degrees)`);
  checks.push(tracker.verify("handbrake drift"));
  truck.remove();

  // Release with W and steer still held: grip returns just the same (#48). The limit is measured: in a turn at
  // full grip slipAngle reads 2.6 degrees, one tick of turning (run 4ac2a928); before the fix it read 11.6 (513f6d5f).
  for (const [strafe, key] of [[1, "A"], [-1, "D"]]) {
    park(driver, origin);
    resetArena(dimension, origin);
    truck = spawnTruck(dimension, run, at(origin, 0, -4));
    await wait(10);
    await board(driver, truck, 0);
    await drive(driver, 30);
    await drive(driver, 5, { forward: 1, strafe, handbrake: true });
    const slips = [];
    last = truck.location;
    await drive(driver, 24, {
      forward: 1,
      strafe,
      onTick: () => {
        slips.push(Math.abs(slipAngle(truck, last)));
        last = truck.location;
        return false;
      },
    });
    const shown = slips.map(s => s.toFixed(1)).join(", ");
    const settled = Math.max(...slips.slice(12));
    if (slips[0] < 5) throw new Error(`Drift with ${key} was not sliding at release: ${shown}`);
    if (settled > 4) throw new Error(`Grip did not return with W and ${key} held: slip up to ${settled.toFixed(1)} degrees from 12 ticks after release (${shown})`);
    checks.push(`grip regained within 0.6 s of release with W and ${key} held (slip up to ${settled.toFixed(1)} degrees after that)`);
    truck.remove();
  }
  return checks;
}

// What the client is sent to roll the wheels by (#56): blake:wheel_speed, degrees per tick along the truck's facing (a
// 12.5 px tire turns once in 4.9 blocks, 73.3 degrees a block; capped at 36), and blake:wheels_locked, the rear wheels held
// by Space. How the client draws them is Client Input Run wheel_views.
async function wheel_roll({ dimension, origin, driver, run }) {
  const checks = [];
  let truck;
  let ahead;
  // Drive for `ticks` and return, for each, how far the truck moved ahead, the wheel speed and the lock.
  const watch = async (ticks, controls) => {
    const seen = [];
    let last = truck.location;
    await drive(driver, ticks, {
      forward: 0, ...controls,
      onTick: () => {
        const now = truck.location;
        seen.push({ moved: +((now.x - last.x) * ahead.x + (now.z - last.z) * ahead.z).toFixed(3), roll: truck.getProperty("blake:wheel_speed"), locked: truck.getProperty("blake:wheels_locked") });
        last = now;
        return false;
      },
    });
    return seen;
  };
  const expect = (label, seen, isRight) => {
    const wrong = seen.findIndex(tick => !isRight(tick));
    if (wrong >= 0) throw new Error(`${label}: wrong on tick ${wrong} of ${JSON.stringify(seen.map(({ moved, roll, locked }) => [moved, roll, locked]))} [moved, wheel speed, locked]`);
  };
  const still = ({ roll }) => roll === 0;
  const start = async (z, build, x = 0, yaw = 0) => {
    truck?.remove();
    await wait(1);
    park(driver, origin);
    resetArena(dimension, origin);
    build?.();
    truck = spawnTruck(dimension, run, at(origin, x, z), yaw);
    ahead = { x: Math.round(-Math.sin(yaw * Math.PI / 180)), z: Math.round(Math.cos(yaw * Math.PI / 180)) };
    await wait(10);
    await board(driver, truck, 0);
  };

  await start(2);
  expect("parked", await watch(10), tick => still(tick) && !tick.locked);
  const slow = (await watch(40, { forward: 0.3 })).slice(-10);
  expect("W at 0.3 throttle", slow, ({ moved, roll, locked }) => moved > 0.25 && Math.abs(roll - moved * 73.3) <= 2 && !locked);
  checks.push(`driving at ${slow[9].moved.toFixed(2)} blocks/tick the wheels turn ${slow[9].roll} degrees a tick, free; parked, 0`);
  const fast = (await watch(30, { forward: 1 })).slice(-5);
  expect("full W", fast, ({ roll, locked }) => roll === 36 && !locked);
  const braking = await watch(30, { handbrake: true });
  // The first tick shows what was set before Space went down.
  expect("Space at speed", braking.slice(1), ({ moved, roll, locked }) => locked && (moved > 0.05 ? roll > 0 : roll >= 0));
  if (braking.filter(({ moved }) => moved > 0.05).length < 5) throw new Error("Space stopped the truck within 5 ticks, so the wheels were not seen on the slide");
  expect("stopped by Space", braking.slice(-5), still);
  checks.push(`full W: ${fast[4].roll} degrees a tick (the cap); Space at speed locked the rear wheels at once while the front ones slowed from ${braking[1].roll} to 0`);

  await start(2);
  await watch(20, { forward: 1 });
  const coasting = await watch(60);
  expect("coasting", coasting.slice(1), ({ moved, roll, locked }) => !locked && (moved > 0.05 ? roll > 0 : roll >= 0));
  expect("coasted to a stop", coasting.slice(-5), still);
  const reversing = (await watch(40, { forward: -1 })).slice(-10);
  expect("S", reversing, ({ moved, roll, locked }) => moved < -0.3 && Math.abs(roll - moved * 73.3) <= 2 && !locked);
  checks.push(`coasting they slowed to 0, free; reversing at ${(-reversing[9].moved).toFixed(2)} blocks/tick they turn ${reversing[9].roll} degrees a tick`);

  for (const [x, yaw, facing] of [[-8, -90, "+X"], [8, 90, "-X"]]) {
    await start(20, undefined, x, yaw);
    const onward = (await watch(25, { forward: 0.3 })).slice(-5);
    expect(`W facing ${facing}`, onward, ({ moved, roll }) => moved > 0.2 && Math.abs(roll - moved * 73.3) <= 2);
    await watch(20);
    const back = (await watch(20, { forward: -1 })).slice(-5);
    expect(`S facing ${facing}`, back, ({ moved, roll }) => moved < -0.2 && Math.abs(roll - moved * 73.3) <= 2);
    checks.push(`facing ${facing}: ${onward[4].roll} degrees a tick under W, ${back[4].roll} under S`);
  }

  await start(2, () => fill(dimension, at(origin, -4, 12), at(origin, 4, 12, GROUND_Y + 3), "stone"));
  const blocked = (await watch(60, { forward: 1 })).slice(-20);
  expect("W held against a wall", blocked, ({ moved, roll }) => Math.abs(moved) < 0.05 && Math.abs(roll) <= 3);
  checks.push(`W held against a wall: at most ${Math.max(...blocked.map(({ roll }) => Math.abs(roll)))} degrees a tick`);

  await start(4, () => fill(dimension, at(origin, -8, 6, GROUND_Y - 3), at(origin, 8, 70, GROUND_Y - 1), "water"));
  await watch(25, { forward: 1 });
  const afloat = await watch(15, { forward: 1 });
  if (dimension.getBlock(truck.location)?.typeId !== "minecraft:water") throw new Error("the truck is not afloat");
  expect("W afloat", afloat, ({ roll, locked }) => roll === 36 && !locked);
  const drifting = await watch(60);
  expect("afloat, at rest", drifting.slice(-5), still);
  checks.push(`afloat: ${afloat[14].roll} degrees a tick under W, 0 at rest`);
  truck.remove();
  return checks;
}

async function crush_stomp({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const bystander = spawnPlayer("SimulatedBystander");
  await wait(10);
  for (const height of [4, 3, 2]) {
    park(driver, origin);
    park(bystander, origin);
    resetArena(dimension, origin);
    // A ledge of the given height; drive off it slowly and land on a mob placed beneath the
    // truck just before touchdown, so no Tire Trample hit precedes the landing.
    fill(dimension, at(origin, -4, 0), at(origin, 4, 8, GROUND_Y + height - 1), "stone");
    const top = GROUND_Y + height;
    const truck = spawnTruck(dimension, run, at(origin, 0, 3, top));
    const stomping = height >= 3;
    // On the stomping drop, a tamed wolf, another player, and a parked truck stand inside the
    // Crush Stomp radius beside the landing; they wait clear of the ledge until placed.
    const wolf = stomping ? tamedWolf(dimension, bystander, at(origin, -8, -4)) : undefined;
    await wait(10);
    await board(driver, truck, 0);
    let placed = false;
    const bystanders = [];
    const hits = await recordTruckHits(async () => {
      await drive(driver, 40, {
        forward: 0.3,
        onTick: () => {
          if (!placed && truck.location.y < GROUND_Y + 1.5) {
            placed = true;
            const t = truck.location;
            dimension.spawnEntity("minecraft:zombie", { x: t.x, y: GROUND_Y, z: t.z });
            if (stomping) {
              wolf.teleport({ x: t.x + 2.3, y: GROUND_Y, z: t.z });
              bystander.teleport({ x: t.x + 2.3, y: GROUND_Y, z: t.z + 2 });
              const parked = spawnTruck(dimension, run, { x: t.x - 3.0, y: GROUND_Y, z: t.z + 0.5 });
              bystanders.push(
                { label: "tamed wolf", entity: wolf, before: health(wolf) },
                { label: "bystander player", entity: bystander, before: health(bystander) },
                { label: "parked truck", entity: parked, before: health(parked) });
            }
          }
          const landed = placed && truck.location.y < GROUND_Y + 0.05;
          // Crush Stomp measures its radius from the truck at touchdown; the shockwave's impulse
          // only moves them on a later tick.
          if (landed) {
            for (const bystander of bystanders) {
              bystander.atLanding = bystander.entity.isValid ? horizontal(bystander.entity.location, truck.location) : Infinity;
            }
          }
          return landed;
        },
      });
      await wait(10);
    });
    if (!placed) throw new Error(`Truck never drove off the ${height}-block ledge`);
    // Crush Stomp deals contact damage; Tire Trample deals entity-attack damage.
    const crush = hits.find(hit => hit.typeId === "minecraft:zombie" && hit.cause === EntityDamageCause.contact);
    if (height >= 3 && !crush) throw new Error(`${height}-block drop did not Crush Stomp the mob beneath: ${JSON.stringify(hits.map(h => [h.cause, h.damage]))}`);
    if (crush && crush.damage < 60) throw new Error("Crush Stomp damage below lethal threshold: " + crush.damage);
    if (height < 3 && crush) throw new Error(`${height}-block drop Crush Stomped (drops under 3 blocks must not)`);
    if (health(driver) !== PLAYER_MAX_HEALTH) throw new Error("Driver was hurt by the landing: " + health(driver));
    const harm = bystanderHarm(hits, bystanders);
    if (harm.length) throw new Error(`${height}-block Crush Stomp hurt a protected bystander: ${harm.join("; ")}`);
    // Every bystander must have been inside the radius at touchdown, or sparing it proves nothing.
    for (const { label, atLanding } of bystanders) {
      if (!(atLanding < CRUSH_STOMP_RADIUS)) throw new Error(`${label} was ${atLanding?.toFixed(2)} blocks from the landing, outside the Crush Stomp radius`);
    }
    checks.push(stomping
      ? `${height}-block drop: Crush Stomp dealt ${crush.damage} damage to the mob beneath; driver unhurt`
      : `${height}-block drop: no Crush Stomp`);
    if (stomping) {
      checks.push(`${height}-block drop: a tamed wolf, another player, and a parked truck inside the radius ` +
        `(${bystanders.map(b => b.atLanding.toFixed(2)).join(", ")} blocks at touchdown) were not hit and lost no health`);
    }
    truck.remove();
  }
  return checks;
}

// Driving down steps is not a drop as long as the truck touches down at least every 3 blocks of height (#49). It does
// on 1-block steps 2 or more apart and, at half throttle, on stair blocks; faster down stairs it flies off the top
// and lands 4.5 blocks lower (run 33171fd0), which is a drop and is not tested here. Pigs stand beside the lane, in
// reach of a Crush Stomp and out of the wheels' way; the same rows beside a 4-block ledge show that a stomp hits them.
async function downhill_no_stomp(context) {
  const checks = [];
  for (const descent of [
    { label: "4-block ledge", rise: 4, length: 1, steps: 1, forward: 0.3, stomps: true },
    { label: "1-block steps 2 apart at half throttle", rise: 1, length: 2, steps: 8, forward: 0.5 },
    { label: "1-block steps 3 apart at full throttle", rise: 1, length: 3, steps: 8, forward: 1 },
    { label: "1-block steps 2 apart at full throttle", rise: 1, length: 2, steps: 8, forward: 1 },
    { label: "stair blocks at half throttle", rise: 1, length: 1, steps: 8, forward: 0.5, stairs: true },
  ]) {
    const { hits, deepest } = await driveDown(context, descent);
    // Crush Stomp deals contact damage; Tire Trample deals entity-attack damage.
    const crushed = hits.filter(hit => hit.cause === EntityDamageCause.contact).length;
    if (descent.stomps && !crushed) throw new Error(`${descent.label}: no Crush Stomp reached the pigs beside the lane, so sparing them proves nothing`);
    if (!descent.stomps && deepest >= 3) throw new Error(`${descent.label}: the truck flew ${deepest.toFixed(2)} blocks down between touchdowns, a real drop`);
    if (!descent.stomps && crushed) throw new Error(`${descent.label}: driving down Crush Stomped ${crushed} of the pigs beside the lane`);
    checks.push(`${descent.label}: ${crushed ? `Crush Stomp hit ${crushed} of the pigs beside the lane` : "no Crush Stomp"} (at most ${deepest.toFixed(2)} blocks down between touchdowns)`);
  }
  return checks;
}

// Drive off a plateau and down `steps` steps, each `rise` high and `length` long, to flat ground, between two rows of
// pigs that stand still 3.2 blocks from the lane's middle, one per block. Returns the hits the truck dealt and the
// most height it lost between two touchdowns.
async function driveDown({ dimension, origin, driver, run }, { label, rise, length, steps, forward, stairs = false }) {
  park(driver, origin);
  resetArena(dimension, origin);
  const edge = 20;
  const heightAt = z => rise * Math.max(0, steps - Math.max(0, Math.floor((z - edge) / length) + 1));
  fill(dimension, at(origin, -4, -5), at(origin, 4, edge - 1, GROUND_Y + rise * steps - 1), "stone");
  const bottom = edge + (steps - 1) * length;
  for (let z = edge; z < bottom; z++) fill(dimension, at(origin, -4, z), at(origin, 4, z, GROUND_Y + heightAt(z) - 1), "stone");
  if (stairs) {
    // Stair blocks facing uphill (weirdo_direction 3 rises toward -Z) on every step's edge.
    for (let i = 0; i < steps; i++) {
      const z = edge + i * length;
      fill(dimension, at(origin, -4, z, GROUND_Y + heightAt(z)), at(origin, 4, z, GROUND_Y + heightAt(z)), 'stone_stairs ["weirdo_direction"=3]');
    }
  }
  const pigs = [];
  for (let z = edge; z <= bottom + 6; z++) {
    for (const x of [-3.2, 3.2]) {
      const pig = dimension.spawnEntity("minecraft:pig", at(origin, x, z, GROUND_Y + heightAt(z) + (stairs && z < edge + steps ? 1 : 0)));
      pig.addEffect("slowness", 1200, { amplifier: 255, showParticles: false });
      pigs.push(pig);
    }
  }
  const truck = spawnTruck(dimension, run, at(origin, 0, -3, GROUND_Y + rise * steps));
  await wait(10);
  await board(driver, truck, 0);
  let deepest = 0;
  let touchdownY = GROUND_Y + rise * steps;
  const hits = await recordTruckHits(async () => {
    await drive(driver, 200, {
      forward,
      onTick: () => {
        if (truck.isOnGround) {
          deepest = Math.max(deepest, touchdownY - truck.location.y);
          touchdownY = truck.location.y;
        }
        return truck.location.z - origin.z > bottom + 14;
      },
    });
  });
  if (truck.location.z - origin.z < bottom + 10) throw new Error(`${label}: truck stopped at z ${(truck.location.z - origin.z).toFixed(1)}`);
  truck.remove();
  for (const pig of pigs) if (pig.isValid) pig.remove();
  return { hits, deepest };
}

async function shock_absorption({ dimension, origin, driver, run }) {
  // A 16-block mesa; drive off the edge with a Survival driver aboard.
  fill(dimension, at(origin, -4, 0), at(origin, 4, 8, GROUND_Y + 15), "stone");
  const top = GROUND_Y + 16;
  const truck = spawnTruck(dimension, run, at(origin, 0, 3, top));
  await wait(10);
  await board(driver, truck, 0);
  await drive(driver, 30, { onTick: () => truck.location.y < GROUND_Y + 0.5 });
  await wait(40);
  if (truck.location.y > GROUND_Y + 1) throw new Error("Truck never reached the ground: y=" + truck.location.y);
  if (health(driver) !== PLAYER_MAX_HEALTH) throw new Error("Rider took fall damage: health " + health(driver));
  if (health(truck) !== TRUCK_MAX_HEALTH) throw new Error("Truck took fall damage: health " + health(truck));
  if (riders(truck)[0]?.id !== driver.id) throw new Error("Driver was not kept seated through the drop");
  return ["16-block drop: rider and truck took no fall damage", "driver stayed seated through the landing"];
}

// Pneumatic Shock Absorption with both seats taken, then exits as a real rider makes them. A real
// Sneak never reads as sneaking on a rider (Client Input Run sneak_during_drop), so inside the
// landing window the add-on puts a rider who leaves back in the seat, still protected; once the
// window has passed, the same exit lets them go and fall damage lands; later on-foot falls hurt both
// (no leak). The exits are engine dismounts (ejectRider) and isSneaking is never set.
async function two_seat_drop({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const height = 8;
  fill(dimension, at(origin, -4, 0), at(origin, 4, 8, GROUND_Y + height - 1), "stone");
  const truck = spawnTruck(dimension, run, at(origin, 0, 3, GROUND_Y + height));
  await wait(10);
  await board(driver, truck, 0);
  const passenger = spawnPlayer("SimulatedPassenger");
  await wait(10);
  await board(passenger, truck, 1);
  let landedAt;
  await drive(driver, 60, {
    forward: 0.3,
    onTick: () => {
      if (truck.isOnGround && truck.location.y < GROUND_Y + 0.05) landedAt = system.currentTick;
      return landedAt !== undefined;
    },
  });
  if (landedAt === undefined) throw new Error(`Truck never landed after the ${height}-block drop: y=${(truck.location.y - GROUND_Y).toFixed(2)}`);
  await wait(1);
  const seated = riders(truck).map(rider => rider?.id);
  if (seated[0] !== driver.id || seated[1] !== passenger.id) throw new Error("Riders were not kept seated through the drop");
  const healths = { truck: health(truck), driver: health(driver), passenger: health(passenger) };
  if (healths.truck !== TRUCK_MAX_HEALTH || healths.driver !== PLAYER_MAX_HEALTH || healths.passenger !== PLAYER_MAX_HEALTH) {
    throw new Error(`${height}-block drop caused fall damage: ${JSON.stringify(healths)}`);
  }
  checks.push(`${height}-block drop with both seats taken: truck ${healths.truck}/${TRUCK_MAX_HEALTH}, ` +
    `driver and passenger ${PLAYER_MAX_HEALTH}/${PLAYER_MAX_HEALTH}, both still seated`);

  const rideable = truck.getComponent("minecraft:rideable");
  const seatOf = player => riders(truck).findIndex(rider => rider?.id === player.id);
  const fall = { cause: EntityDamageCause.fall };
  // Inside the landing window the passenger leaves; the add-on puts them back, and fall damage to
  // both riders is cancelled.
  rideable.ejectRider(passenger);
  const leftAt = system.currentTick - landedAt;
  await wait(3);
  if (seatOf(passenger) !== 1 || seatOf(driver) !== 0) {
    throw new Error(`Passenger who left ${leftAt} ticks after landing was not put back in seat 1: riders ${JSON.stringify(riders(truck).map(r => r?.name))}`);
  }
  const before = { driver: health(driver), passenger: health(passenger) };
  passenger.applyDamage(4, fall);
  driver.applyDamage(4, fall);
  const probeTick = system.currentTick - landedAt;
  await wait(1);
  const inWindow = { driver: health(driver), passenger: health(passenger) };
  if (inWindow.driver !== before.driver || inWindow.passenger !== before.passenger) {
    throw new Error(`Fall damage ${probeTick} ticks after landing was not cancelled for the riders: ${JSON.stringify({ before, inWindow })}`);
  }
  checks.push(`the passenger who left ${leftAt} ticks after landing was put back in seat 1; ${probeTick} ticks after landing ` +
    `4 fall damage was cancelled for both riders (${inWindow.driver}, ${inWindow.passenger})`);

  // Past the window (8 ticks from the landing), the same exit lets the passenger go and fall damage lands.
  await wait(12);
  rideable.ejectRider(passenger);
  const exitAt = system.currentTick - landedAt;
  await wait(5);
  if (seatOf(passenger) !== -1) throw new Error(`Passenger who left ${exitAt} ticks after landing was put back in the seat`);
  passenger.applyDamage(4, fall);
  await wait(1);
  const afterExit = health(passenger);
  if (!(afterExit < inWindow.passenger)) {
    throw new Error(`Fall protection leaked after the exit: passenger took no fall damage ${exitAt + 5} ticks after landing (${afterExit})`);
  }
  checks.push(`the passenger who left ${exitAt} ticks after landing stayed out, and 4 fall damage hurt them ` +
    `(${inWindow.passenger} -> ${afterExit})`);
  rideable.ejectRider(driver);
  await wait(5);
  if (seatOf(driver) !== -1) throw new Error("Driver who left after the landing window was put back in the seat");

  // Unrelated falls, clear of the truck and the mesa: 6 blocks onto open ground.
  const standing = { driver: health(driver), passenger: health(passenger) };
  driver.teleport(at(origin, -8, 2, GROUND_Y + 6));
  passenger.teleport(at(origin, -8, 6, GROUND_Y + 6));
  await wait(40);
  const after = { driver: health(driver), passenger: health(passenger) };
  if (!(after.driver < standing.driver) || !(after.passenger < standing.passenger)) {
    throw new Error(`Fall protection leaked after the exit: ${JSON.stringify({ standing, after })}`);
  }
  checks.push(`after exiting, a 6-block on-foot fall hurts: driver ${standing.driver} -> ${after.driver}, passenger ${standing.passenger} -> ${after.passenger}`);
  return checks;
}

// Sneak after a drop (#58): after one of under 3 blocks a rider who leaves is let go from the landing on; after one of 3
// or more, exits are undone for 8 ticks from the landing, however often a rider leaves meanwhile, and neither rider's
// exits hold up the other's. The exits are engine dismounts (ejectRider) with isSneaking unset; the add-on sees one on the
// tick after. The client side is the Client Input Run check sneak_after_small_step.
async function exits_after_landing({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const problems = [];
  const passenger = spawnPlayer("SimulatedPassenger");
  await wait(10);
  for (const [height, exits] of [
    [1, [["passenger", 0, "out"], ["driver", 3, "out"]]],
    [2, [["driver", 0, "out"], ["passenger", 3, "out"]]],
    [4, [["passenger", 0, "back"], ["passenger", 3, "back"], ["passenger", 6, "back"], ["driver", 9, "out"], ["passenger", 12, "out"]]],
  ]) {
    park(driver, origin);
    park(passenger, origin);
    resetArena(dimension, origin);
    const platform = [at(origin, -4, 0, GROUND_Y + height - 1), at(origin, 4, 8, GROUND_Y + height - 1)];
    fill(dimension, ...platform, "stone");
    const truck = spawnTruck(dimension, run, at(origin, 0, 4, GROUND_Y + height));
    await wait(10);
    await board(driver, truck, 0);
    await board(passenger, truck, 1);
    const players = { driver, passenger };
    const isAboard = player => riders(truck).some(rider => rider?.id === player.id);
    await wait(10);
    fill(dimension, ...platform, "air");
    for (let tick = 0; tick < 40 && !(truck.isOnGround && truck.location.y < GROUND_Y + 0.05); tick++) await wait(1);
    if (!truck.isOnGround) throw new Error(`the truck never landed after a ${height}-block drop`);
    const landed = system.currentTick;
    const seen = [];
    for (const [who, after, expected] of exits) {
      while (system.currentTick < landed + after) await wait(1);
      truck.getComponent("minecraft:rideable").ejectRider(players[who]);
      await wait(2);
      const result = isAboard(players[who]) ? "back" : "out";
      seen.push(`${who} left ${after} ticks after landing: ${result}`);
      if (result !== expected) problems.push(`${height}-block drop: the ${who} who left ${after} ticks after landing is ${result}, not ${expected}`);
    }
    await wait(20);
    for (const player of [driver, passenger]) {
      if (isAboard(player)) problems.push(`${height}-block drop: ${player.name} is still aboard`);
      if (health(player) !== PLAYER_MAX_HEALTH) problems.push(`${height}-block drop: hurt ${player.name}, health ${health(player)}`);
    }
    // Their protection ended with the exit: a fall on foot hurts.
    for (const player of [driver, passenger]) {
      const before = health(player);
      player.applyDamage(4, { cause: EntityDamageCause.fall });
      await wait(1);
      if (!(health(player) < before)) problems.push(`${height}-block drop: ${player.name} still took no fall damage after leaving`);
      player.getComponent("minecraft:health").resetToMaxValue();
    }
    checks.push(`${height}-block drop: ${seen.join(", ")}; both unhurt by the drop, and a later fall hurts both`);
    truck.remove();
  }
  if (problems.length) throw new Error(problems.join("; "));
  return checks;
}

// A driver the engine detaches mid-drop with a passenger aboard is put back in the Driver Seat, ahead of
// the passenger, and keeps the controls. addRider appends and the engine seats riders in list order (run
// bc1ec0a3: ejecting the driver moved the passenger to the Driver Seat), so a plain re-add would hand the
// passenger the wheel. The exit is an engine dismount (ejectRider) with isSneaking unset; the same exit
// past the landing window lets the driver go, which shows the eject lands.
async function reseat_keeps_seats({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const height = 8;
  fill(dimension, at(origin, -4, 0), at(origin, 4, 8, GROUND_Y + height - 1), "stone");
  const truck = spawnTruck(dimension, run, at(origin, 0, 3, GROUND_Y + height));
  await wait(10);
  await board(driver, truck, 0);
  const passenger = spawnPlayer("SimulatedPassenger");
  await wait(10);
  await board(passenger, truck, 1);
  const rideable = truck.getComponent("minecraft:rideable");
  const names = () => riders(truck).map(rider => rider?.name);
  const seated = []; // [ticks since the eject, rider names], every tick until 10 ticks after landing
  let ejectedAt;
  let ejectedY;
  let landedAt;
  // Every hurt to a rider during the drop, with its cause, so a failure names what hurt them.
  const hurts = [];
  const hurtListener = world.afterEvents.entityHurt.subscribe(event => {
    const who = [driver, passenger].find(player => player.id === event.hurtEntity.id);
    if (who) hurts.push({ who: who.name, cause: event.damageSource.cause, damage: event.damage, tick: system.currentTick - (ejectedAt ?? system.currentTick) });
  });
  try {
    await drive(driver, 90, {
      forward: 0.3,
      onTick: () => {
        const y = truck.location.y - GROUND_Y;
        if (ejectedAt === undefined) {
          if (truck.isOnGround || y > height - 1.5 || y < 2) return false;
          rideable.ejectRider(driver);
          ejectedAt = system.currentTick;
          ejectedY = y;
          return false;
        }
        seated.push([system.currentTick - ejectedAt, names()]);
        if (landedAt === undefined && truck.isOnGround && y < 0.05) landedAt = system.currentTick;
        return landedAt !== undefined && system.currentTick - landedAt >= 10;
      },
    });
  } finally {
    world.afterEvents.entityHurt.unsubscribe(hurtListener);
  }
  if (ejectedAt === undefined) throw new Error(`Truck never fell free of the mesa: y=${(truck.location.y - GROUND_Y).toFixed(2)}`);
  if (landedAt === undefined) throw new Error(`Truck never landed after the ${height}-block drop: y=${(truck.location.y - GROUND_Y).toFixed(2)}`);
  const expected = JSON.stringify([driver.name, passenger.name]);
  const trace = seated.map(([t, who]) => `+${t} [${who.join(",")}]`).join(" ");
  const settledAt = seated.find(([, who]) => JSON.stringify(who) === expected)?.[0];
  if (settledAt === undefined || settledAt > 4) {
    throw new Error(`Driver ejected at y=${ejectedY.toFixed(2)} was not back in the Driver Seat ahead of the passenger within 4 ticks: ${trace}`);
  }
  if (seated.some(([t, who]) => t > settledAt && JSON.stringify(who) !== expected)) {
    throw new Error(`Riders changed again after the driver was put back: ${trace}`);
  }
  const healths = { truck: health(truck), driver: health(driver), passenger: health(passenger) };
  if (healths.truck !== TRUCK_MAX_HEALTH || healths.driver !== PLAYER_MAX_HEALTH || healths.passenger !== PLAYER_MAX_HEALTH ||
      hurts.length) {
    throw new Error(`The drop hurt someone: ${JSON.stringify({ healths, hurts })}`);
  }
  checks.push(`driver ejected at y=${ejectedY.toFixed(2)} of the ${height}-block drop; riders read [driver, passenger] from ${settledAt} ticks after ` +
    `the eject through ${seated.at(-1)[0]} (${trace}); after landing truck ${healths.truck}/${TRUCK_MAX_HEALTH}, ` +
    `driver and passenger ${PLAYER_MAX_HEALTH}/${PLAYER_MAX_HEALTH}, no hurt to either`);

  // Each sits on their own side of the cab: the driver on the truck's left, the passenger on its right.
  await wait(20);
  const head = headingVector(yawOf(truck));
  const sideOf = player => ((player.location.x - truck.location.x) * head.z - (player.location.z - truck.location.z) * head.x);
  const sides = { driver: +sideOf(driver).toFixed(2), passenger: +sideOf(passenger).toFixed(2) };
  if (!(sides.driver > 0.2 && sides.passenger < -0.2)) throw new Error(`Riders are not in their own seats: ${JSON.stringify(sides)} blocks left of the middle`);
  checks.push(`driver ${sides.driver} blocks left of the middle, passenger ${sides.passenger}`);

  // Only the driver drives.
  const parked = truck.location;
  await holdMovement(passenger, { x: 0, y: 1 }, 30);
  const passengerMoved = horizontal(truck.location, parked);
  if (passengerMoved > 0.5) throw new Error(`Passenger's input moved the truck ${passengerMoved.toFixed(2)} blocks`);
  const before = truck.location;
  await drive(driver, 20);
  const driverMoved = horizontal(truck.location, before);
  if (driverMoved < 5) throw new Error(`Driver's input moved the truck only ${driverMoved.toFixed(2)} blocks`);
  checks.push(`the passenger's input moved the truck ${passengerMoved.toFixed(2)} blocks and the driver's ${driverMoved.toFixed(1)} blocks in 20 ticks`);

  // Past the landing window the same exit lets the driver go.
  rideable.ejectRider(driver);
  await wait(5);
  if (names().includes(driver.name)) throw new Error("Driver who left on steady ground was put back in the seat");
  checks.push("the same eject on steady ground, past the landing window, let the driver go");
  return checks;
}

// Over lava with no dry land in reach, a driver who leaves is kept in the Driver Seat with the passenger
// still behind them. Restoring the seat order takes the passenger off for one tick over the lava, so the
// passenger must come back unburnt (run 54b74e83 measured this before it became a scenario).
async function lava_stay_keeps_seats({ dimension, origin, driver, run, spawnPlayer }) {
  fill(dimension, at(origin, -11, 0, GROUND_Y - 3), at(origin, 11, 78, GROUND_Y - 1), "lava");
  fill(dimension, at(origin, -7, 1, GROUND_Y - 3), at(origin, -6, 5, GROUND_Y - 1), "stone");
  const truck = spawnTruck(dimension, run, at(origin, -4, 3));
  await wait(30);
  await board(driver, truck, 0, at(origin, -6, 3));
  const passenger = spawnPlayer("SimulatedPassenger");
  await wait(10);
  await board(passenger, truck, 1, at(origin, -6, 3));
  await drive(driver, 30);
  await drive(driver, 30, { forward: 0 });
  if (dimension.getBlock(truck.location)?.typeId !== "minecraft:lava") throw new Error("Truck is not afloat in lava");
  if (findDryLanding(dimension, truck.location)) throw new Error("Dry land is in reach, so a driver who leaves would be set down, not kept");

  const names = () => riders(truck).map(rider => rider?.name);
  const expected = JSON.stringify([driver.name, passenger.name]);
  const burns = [EntityDamageCause.lava, EntityDamageCause.fire, EntityDamageCause.fireTick];
  const hurts = [];
  const hurtListener = world.afterEvents.entityHurt.subscribe(event => {
    if ([driver.id, passenger.id].includes(event.hurtEntity.id) && burns.includes(event.damageSource.cause)) {
      hurts.push({ who: event.hurtEntity.name, cause: event.damageSource.cause, damage: event.damage });
    }
  });
  const seated = [];
  const passengerBlocks = new Set();
  try {
    truck.getComponent("minecraft:rideable").ejectRider(driver);
    for (let tick = 0; tick < 60; tick++) {
      await wait(1);
      seated.push(names());
      passengerBlocks.add(dimension.getBlock(passenger.location)?.typeId);
    }
  } finally {
    world.afterEvents.entityHurt.unsubscribe(hurtListener);
  }
  const trace = seated.slice(0, 6).map((who, tick) => `+${tick + 1} [${who.join(",")}]`).join(" ");
  const settledAt = seated.findIndex(who => JSON.stringify(who) === expected);
  if (settledAt < 0 || settledAt > 3) throw new Error(`Driver who left over lava was not back ahead of the passenger within 4 ticks: ${trace}`);
  if (seated.slice(settledAt).some(who => JSON.stringify(who) !== expected)) throw new Error(`Riders changed again after the driver was put back: ${trace}`);
  const burning = [driver, passenger].filter(player => player.getComponent("minecraft:onfire")).map(player => player.name);
  if (hurts.length || burning.length || passengerBlocks.has("minecraft:lava")) {
    throw new Error(`Restoring the seats over lava burned a rider: ${JSON.stringify({ hurts, burning, passengerBlocks: [...passengerBlocks] })}`);
  }
  return [
    `over lava with no dry land in reach, the driver who left was back ahead of the passenger ${settledAt + 1} ticks later (${trace}) and stayed for 60 ticks`,
    `no lava or fire damage to either rider, nobody burning, passenger never in a lava block (${[...passengerBlocks].join(", ")})`,
  ];
}

// A truck that drops into water or lava ends the drop once it floats (#50): a rider who leaves is treated as on any
// floating truck, and climbing ashore is no landing. The pool is 11 blocks deep, so the truck never touches its floor.
// The exits are engine dismounts (ejectRider) with isSneaking unset, as a real Sneak looks to the add-on; the client
// side is the Client Input Run check sneak_after_splash.
async function liquid_drop(context, liquid) {
  const checks = [];
  const problems = [];
  for (const entry of [
    { label: "off a level shore", bank: 0 },
    { label: "off a 1-block bank", bank: 1 },
    { label: "off a 2-block bank", bank: 2 },
    { label: "dropped from 8 blocks up", up: 8 },
    { label: "dropped from 8 blocks up, the driver aboard until ashore", up: 8, staysAboard: true },
    { label: "let go partway up a bank 2 above the surface", bank: 0, farBank: 2 },
  ]) {
    try {
      checks.push(...await dropIntoLiquid(context, liquid, entry));
    } catch (error) {
      problems.push(`${liquid}, ${entry.label}: ${error.message}`);
    }
  }
  if (problems.length) throw new Error(problems.join(" | "));
  return checks;
}

async function dropIntoLiquid({ dimension, origin, driver, run }, liquid, { label, bank = 0, up = 0, farBank = 0, staysAboard = false }) {
  const surface = GROUND_Y + 8; // walking level of a shore flush with the liquid
  const farShore = 35;
  park(driver, origin);
  resetArena(dimension, origin);
  await wait(5);
  // Clear of the park spot (z -4), where the driver waits.
  fill(dimension, at(origin, -11, -2), at(origin, 11, 55, surface - 1), "stone");
  fill(dimension, at(origin, -10, 8, GROUND_Y - 3), at(origin, 10, farShore - 1, surface - 1), liquid);
  if (bank) fill(dimension, at(origin, -5, -2, surface), at(origin, 5, 7, surface + bank - 1), "stone");
  if (farBank) fill(dimension, at(origin, -10, farShore, surface), at(origin, 10, farShore + 3, surface + farBank - 1), "stone");
  const platform = [at(origin, -4, 14, surface + up - 1), at(origin, 4, 24, surface + up - 1)];
  if (up) fill(dimension, ...platform, "stone");
  const truck = spawnTruck(dimension, run, at(origin, 0, up ? 19 : 2, surface + Math.max(bank, up)));
  await wait(10);
  await board(driver, truck, 0);
  const rideable = truck.getComponent("minecraft:rideable");
  const isAboard = () => riders(truck).some(rider => rider?.id === driver.id);
  const inLiquid = () => dimension.getBlock(truck.location)?.typeId === `minecraft:${liquid}`;
  const height = () => truck.location.y - surface;

  // Into the liquid, then no input until the truck has settled.
  let fastest = 0;
  let deepest = 0;
  let grounded = 0;
  const watch = () => {
    fastest = Math.min(fastest, truck.getVelocity().y);
    if (inLiquid()) {
      deepest = Math.min(deepest, height());
      if (truck.isOnGround) grounded++;
    }
  };
  if (up) fill(dimension, ...platform, "air");
  else if (farBank) {
    let lifted = false;
    await drive(driver, 120, { onTick: () => (lifted = truck.location.z - origin.z > 30 && height() > 1) });
    if (!lifted) throw new Error(`the truck never rose a block at the far bank: z ${(truck.location.z - origin.z).toFixed(1)}, y ${height().toFixed(2)}`);
  } else await drive(driver, 60, { forward: 0.6, onTick: () => (watch(), truck.location.z - origin.z > 15) });
  await drive(driver, 80, { forward: 0, onTick: () => (watch(), false) });
  if (!inLiquid() || Math.abs(truck.getVelocity().y) > 0.1) throw new Error(`the truck does not float still: y ${height().toFixed(2)}, vy ${truck.getVelocity().y.toFixed(2)}`);
  const seen = `fastest fall ${(-fastest).toFixed(2)} blocks/tick, deepest ${deepest.toFixed(2)}, afloat at ${height().toFixed(2)}, isOnGround on ${grounded} of the ticks in the ${liquid}`;
  if ((bank || up || farBank) && fastest > -0.25) throw new Error(`the truck never fell fast enough for a drop: ${seen}`);
  if (!isAboard()) throw new Error("the driver lost the seat on the way in");
  if (health(driver) !== PLAYER_MAX_HEALTH) throw new Error(`the drop hurt the driver: health ${health(driver)}`);
  const problems = [];

  // At a bank land is always in reach; elsewhere there is none until the islet is built.
  if (!farBank && !staysAboard) {
    if (findDryLanding(dimension, truck.location)) throw new Error("dry land is in reach, so this does not show an exit without any");
    rideable.ejectRider(driver);
    await wait(15);
    if (liquid === "lava" ? !isAboard() : isAboard()) problems.push(`with no land in reach the driver who left is ${isAboard() ? "back in the seat" : "in the lava"}`);
  }
  const t = truck.location;
  const islet = [{ x: t.x + 3, y: surface - 1, z: t.z - 1 }, { x: t.x + 4, y: surface - 1, z: t.z + 1 }];
  if (!staysAboard) {
    fill(dimension, ...islet, "stone");
    if (!isAboard()) await board(driver, truck, 0, { x: t.x + 3, y: surface, z: t.z });
    await wait(20);
    rideable.ejectRider(driver);
    await wait(15);
    const p = driver.location;
    const stands = p.y > surface - 0.1 && !dimension.getBlock({ x: p.x, y: p.y - 0.5, z: p.z })?.isLiquid;
    if (isAboard() || !stands) problems.push(`with land in reach the driver who left is ${isAboard() ? "back in the seat" : `at y ${(p.y - surface).toFixed(2)}, not on it`}`);
    if (health(driver) !== PLAYER_MAX_HEALTH) problems.push(`the exits hurt the driver: health ${health(driver)}`);
  }

  // Ashore over a level bank between two rows of pigs, in reach of a Crush Stomp and out of the wheels' way.
  if (!farBank) {
    if (!isAboard()) await board(driver, truck, 0, { x: t.x + 3, y: surface, z: t.z });
    fill(dimension, ...islet, liquid);
    const pigs = [];
    for (let z = farShore; z < farShore + 10; z++) {
      for (const x of [-3.2, 3.2]) {
        const pig = dimension.spawnEntity("minecraft:pig", at(origin, x, z, surface));
        pig.addEffect("slowness", 1200, { amplifier: 255, showParticles: false });
        pigs.push(pig);
      }
    }
    let nearest; // from the first touch of the bank to a pig
    const hits = await recordTruckHits(() => drive(driver, 100, {
      onTick: () => {
        if (nearest === undefined && truck.isOnGround) nearest = Math.min(...pigs.filter(pig => pig.isValid).map(pig => horizontal(pig.location, truck.location)));
        return truck.location.z - origin.z > farShore + 12;
      },
    }));
    if (truck.location.z - origin.z < farShore + 5) throw new Error(`the truck never got ashore: z ${(truck.location.z - origin.z).toFixed(1)}`);
    if (!(nearest < CRUSH_STOMP_RADIUS)) throw new Error(`the nearest pig was ${nearest?.toFixed(2)} blocks from where the truck touched down, out of a Crush Stomp's reach`);
    await wait(10);
    if (!isAboard()) problems.push("the driver lost the seat on the climb ashore");
    if (health(driver) !== PLAYER_MAX_HEALTH) problems.push(`the climb ashore hurt the driver: health ${health(driver)}`);
    // Crush Stomp deals contact damage; Tire Trample deals entity-attack damage.
    const crushed = hits.filter(hit => hit.cause === EntityDamageCause.contact).length;
    if (crushed) problems.push(`climbing ashore Crush Stomped ${crushed} pigs`);
    for (const pig of pigs) if (pig.isValid) pig.remove();
  }
  truck.remove();
  if (problems.length) throw new Error(`${problems.join("; ")} (${seen})`);
  if (staysAboard) return [`${liquid}, ${label}: unhurt, no Crush Stomp ashore (${seen})`];
  return [`${liquid}, ${label}: ${farBank ? "" : liquid === "lava" ? "with no land in reach the driver stayed seated, " : "with no land in reach the driver swam, "}` +
    `with land in reach they stood on it and stayed out, unhurt${farBank ? "" : "; no Crush Stomp ashore"} (${seen})`];
}

// Water that does not read as water (#50): seagrass, kelp and bubble columns have their own block types, and coral holds
// water. A truck that drops into each drives, lets its driver out and climbs ashore, as in plain water. Last, a floor of
// waterlogged slabs, on which a truck bobs just above the slabs (run f934aa65).
async function underwater_plants({ dimension, origin, driver, run }) {
  const checks = [];
  const problems = [];
  const surface = GROUND_Y + 2;
  const bank = 60;
  for (const plant of ["water", "seagrass", "kelp", "bubble_column", "tube_coral_fan"]) {
    park(driver, origin);
    resetArena(dimension, origin);
    await wait(5);
    const pool = (from, to, block) => fill(dimension, at(origin, -10, 8, GROUND_Y + from), at(origin, 10, bank - 1, GROUND_Y + to), block);
    fill(dimension, at(origin, -11, -2, GROUND_Y - 3), at(origin, 11, 76, surface - 1), "stone");
    pool(-2, -2, plant === "bubble_column" ? "soul_sand" : "dirt");
    pool(-1, 1, plant === "kelp" ? "kelp" : "water");
    if (plant === "seagrass" || plant === "tube_coral_fan") {
      pool(-1, 0, "dirt");
      pool(1, 1, plant);
    }
    if (plant === "tube_coral_fan") {
      for (let x = -10; x <= 10; x++) for (let z = 8; z < bank; z++) dimension.getBlock(at(origin, x, z, surface - 1)).setWaterlogged(true);
    }
    fill(dimension, at(origin, -5, -2, surface), at(origin, 5, 7, surface), "stone");
    const truck = spawnTruck(dimension, run, at(origin, 0, 2, surface + 1));
    await wait(10);
    await board(driver, truck, 0);
    const rideable = truck.getComponent("minecraft:rideable");
    const isAboard = () => riders(truck).some(rider => rider?.id === driver.id);
    const block = () => dimension.getBlock(truck.location)?.typeId;
    let fastest = 0;
    let grounded = 0;
    await drive(driver, 60, { forward: 0.6, onTick: () => ((fastest = Math.min(fastest, truck.getVelocity().y)), truck.location.z - origin.z > 15) });
    if (fastest > -0.25) throw new Error(`${plant}: the truck never fell fast enough for a drop: ${fastest.toFixed(2)}`);
    await drive(driver, 80, { forward: 0, onTick: tick => void (tick >= 60 && truck.isOnGround && grounded++) });
    const [restsIn, from] = [block(), truck.location];
    await drive(driver, 20);
    const moved = truck.location.z - from.z;
    await drive(driver, 60, { forward: 0 });
    const leavesIn = block();
    if (restsIn !== `minecraft:${plant}` || leavesIn !== restsIn || grounded) {
      throw new Error(`the truck does not float in ${plant}: in ${restsIn}, then ${leavesIn}, on the ground on ${grounded} of 20 ticks`);
    }
    if (moved < 4) problems.push(`${plant}: W moved the truck ${moved.toFixed(2)} blocks in 20 ticks`);
    const land = findDryLanding(dimension, truck.location);
    if (land) problems.push(`${plant}: a rider would be set down at ${(land.z - origin.z).toFixed(1)}, on water`);
    rideable.ejectRider(driver);
    await wait(15);
    if (isAboard()) problems.push(`${plant}: the driver who left is back in the seat`);
    else {
      const t = truck.location;
      fill(dimension, { x: t.x + 3, y: surface - 1, z: t.z - 1 }, { x: t.x + 4, y: surface - 1, z: t.z + 1 }, "stone");
      await board(driver, truck, 0, { x: t.x + 3, y: surface, z: t.z });
    }
    await drive(driver, 120, { onTick: () => truck.location.z - origin.z > bank + 5 });
    const reached = truck.location.z - origin.z;
    if (reached < bank + 3) problems.push(`${plant}: W never took the truck ashore (z ${reached.toFixed(1)}, bank at ${bank})`);
    checks.push(`${plant}: afloat at ${(from.y - surface).toFixed(2)}, W moved the truck ${moved.toFixed(2)} blocks in 20 ticks and on ashore; the driver who left stayed out`);
    truck.remove();
  }

  // Air put in place of a waterlogged block leaves its water behind; a second reset takes that away.
  const drain = async () => {
    park(driver, origin);
    resetArena(dimension, origin);
    await wait(5);
    resetArena(dimension, origin);
    await wait(5);
  };
  await drain();
  // All wet, then dry with every fourth row wet, then all wet again, where the truck comes to rest.
  fill(dimension, at(origin, -4, 8), at(origin, 4, 76), "smooth_stone_slab");
  for (let z = 8; z <= 76; z++) {
    if (z >= 20 && z < 32 && z % 4) continue;
    for (let x = -4; x <= 4; x++) dimension.getBlock(at(origin, x, z)).setWaterlogged(true);
  }
  const truck = spawnTruck(dimension, run, at(origin, 0, 12, GROUND_Y + 1));
  await wait(20);
  await board(driver, truck, 0);
  await wait(10);
  const from = truck.location.z;
  let highest = -Infinity;
  await drive(driver, 40, { onTick: () => void (highest = Math.max(highest, truck.location.y - GROUND_Y)) });
  const moved = truck.location.z - from;
  if (moved < 20) problems.push(`waterlogged slabs: W moved the truck ${moved.toFixed(2)} blocks in 40 ticks`);
  if (highest > 0.8) problems.push(`waterlogged slabs: the truck hopped to ${highest.toFixed(2)} above the floor of the slabs`);
  await drive(driver, 60, { forward: 0 });
  if (!dimension.getBlock(truck.location)?.isWaterlogged) throw new Error("the truck did not come to rest over a waterlogged slab");
  truck.getComponent("minecraft:rideable").ejectRider(driver);
  await wait(10);
  const beside = driver.location.x - truck.location.x; // facing +Z, the driver's door is on the +X side
  const stoodAt = driver.location.y - GROUND_Y;
  if (riders(truck).length || beside < TRUCK_WIDTH / 2 + 0.3 || Math.abs(stoodAt - 0.5) > 0.1) {
    problems.push(`waterlogged slabs: the driver who left is ${riders(truck).length ? "in the seat" : `${beside.toFixed(2)} blocks to the door side of the truck's middle, at ${stoodAt.toFixed(2)}`}`);
  }
  checks.push(`waterlogged slabs: W moved the truck ${moved.toFixed(2)} blocks in 40 ticks, over dry ones too, at most ${highest.toFixed(2)} above their floor; the driver got out at the door, ${beside.toFixed(2)} blocks from its middle`);
  truck.remove();
  await drain();
  if (!dimension.getBlock(at(origin, 0, 20))?.isAir) throw new Error("the arena is still under water for the next scenario");
  if (problems.length) throw new Error(problems.join(" | "));
  return checks;
}

async function liquid_drop_water(context) {
  return liquid_drop(context, "water");
}

async function liquid_drop_lava(context) {
  return liquid_drop(context, "lava");
}

async function liquid_crossing({ dimension, origin, driver, run }, liquid) {
  // Liquid pool flush with the ground, then a long 1-block-high bank that doubles as the
  // overland reference lane: the truck must cross liquid at full overland cruising speed.
  buildShore(dimension, origin, liquid, 1);
  const truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  let lowest = Infinity;
  let poolTicks = 0;
  let landTicks = 0;
  let steppedUp = false;
  const trace = [];
  await drive(driver, 200, {
    onTick: tick => {
      const z = truck.location.z - origin.z;
      if (z > 35) trace.push([tick, +z.toFixed(2), +(truck.location.y - GROUND_Y).toFixed(2), +truck.getVelocity().y.toFixed(2)]);
      // Measured after the truck reaches cruising speed (~1.5 s from rest).
      if (z > 9 && z < 38) lowest = Math.min(lowest, truck.location.y);
      if (z > 19 && z < 38) poolTicks++;
      if (z > 43 && z < 48 && truck.location.y >= GROUND_Y + 0.9) steppedUp = true;
      if (z > 52 && z < 71) landTicks++;
      return z > 74;
    },
  });
  const checks = [];
  if (lowest < GROUND_Y - 1.5) throw new Error(`Truck sank in ${liquid}: lowest y ${(lowest - GROUND_Y).toFixed(2)}`);
  checks.push(`floated across ${liquid} (lowest ${(lowest - GROUND_Y).toFixed(2)} relative to the surface)`);
  if (!steppedUp) {
    throw new Error(`Shoreline Step-Up failed: z=${(truck.location.z - origin.z).toFixed(1)} y=${(truck.location.y - GROUND_Y).toFixed(2)} ` +
      `[tick, z, y, vy] ${JSON.stringify(trace.slice(0, 40))}`);
  }
  checks.push("Shoreline Step-Up onto a 1-block bank without a jump");
  if (!landTicks) throw new Error(`Truck never drove the overland lane: z=${(truck.location.z - origin.z).toFixed(1)}`);
  const poolSpeed = 19 / Math.max(poolTicks, 1);
  const landSpeed = 19 / landTicks;
  const speeds = `${liquid} ${poolSpeed.toFixed(2)} vs overland ${landSpeed.toFixed(2)} blocks/tick`;
  // 10% allows for tick-boundary counting over a 19-block window.
  if (poolSpeed < 0.9 * landSpeed) throw new Error(`Not crossing ${liquid} at overland cruising speed: ${speeds}`);
  checks.push(`crossed ${liquid} at overland cruising speed: ${speeds}`);
  if (riders(truck)[0]?.id !== driver.id) throw new Error("Driver lost the seat while crossing " + liquid);
  return { truck, checks };
}

async function flotation_water(context) {
  return (await liquid_crossing(context, "water")).checks;
}

async function flotation_lava(context) {
  const { dimension, origin, driver } = context;
  const { truck, checks } = await liquid_crossing(context, "lava");
  if (health(driver) !== PLAYER_MAX_HEALTH || driver.getComponent("minecraft:onfire")) {
    throw new Error(`Rider not shielded from lava: health ${health(driver)}`);
  }
  checks.push("rider shielded from lava heat");
  // Molten Tire Trample: a heavy mob survives the hit, so ignition is observable.
  const golem = dimension.spawnEntity("minecraft:iron_golem", at(origin, 0, Math.min(77, truck.location.z - origin.z + 6), GROUND_Y + 1));
  await wait(5);
  await drive(driver, 20, { onTick: () => golem.getComponent("minecraft:onfire") !== undefined });
  if (!golem.isValid || !golem.getComponent("minecraft:onfire")) throw new Error("Molten Tire Trample did not ignite the mob");
  checks.push("Molten Tire Trample ignited a mob after leaving lava");
  return checks;
}

// Amphibious Flotation from rest: a truck floating still in the liquid starts on W, follows A/D,
// and once input is released gets no further push and coasts to a stop.
async function liquid_from_rest({ dimension, origin, driver, run }, liquid) {
  const checks = [];
  fill(dimension, at(origin, -11, 0, GROUND_Y - 3), at(origin, 11, 78, GROUND_Y - 1), liquid);
  // Start left of center (A turns toward +X), beside a stone pier to board from.
  fill(dimension, at(origin, -7, 1, GROUND_Y - 3), at(origin, -6, 5, GROUND_Y - 1), "stone");
  const truck = spawnTruck(dimension, run, at(origin, -4, 3));
  await wait(30);
  await board(driver, truck, 0, at(origin, -6, 3));
  const inLiquid = () => dimension.getBlock(truck.location)?.typeId === `minecraft:${liquid}`;

  let start = truck.location;
  await drive(driver, 20, { forward: 0 });
  const idleDrift = horizontal(truck.location, start);
  if (!inLiquid()) throw new Error(`Truck is not floating in ${liquid}: y=${(truck.location.y - GROUND_Y).toFixed(2)}`);
  if (idleDrift > 0.1) throw new Error(`Truck was not at rest in ${liquid}: drifted ${idleDrift.toFixed(2)} blocks in 20 idle ticks`);
  start = truck.location;
  await drive(driver, 20, { forward: 0.6 });
  const ahead = truck.location.z - start.z;
  if (ahead < 2) throw new Error(`W from rest in ${liquid} moved the truck only ${ahead.toFixed(2)} blocks forward in 20 ticks`);
  if (!inLiquid()) throw new Error(`Truck left the ${liquid} while starting`);
  checks.push(`${liquid}: at rest (${idleDrift.toFixed(3)} blocks drift in 20 idle ticks), W moved it ${ahead.toFixed(1)} blocks forward in 20 ticks`);

  for (const [strafe, key] of [[1, "A"], [-1, "D"]]) {
    const yawBefore = yawOf(truck);
    await drive(driver, 12, { forward: 0.6, strafe });
    const turned = yawOf(truck) - yawBefore;
    if (strafe > 0 ? turned > -10 : turned < 10) throw new Error(`${key} in ${liquid} turned the truck ${turned.toFixed(1)} degrees`);
    // Then straight on: once the wheels re-center, propulsion follows the new heading. Measured
    // over the last 5 ticks, when the heading no longer changes within a tick.
    await drive(driver, 7, { forward: 0.6 });
    const from = truck.location;
    await drive(driver, 5, { forward: 0.6 });
    const slip = slipAngle(truck, from);
    if (Math.abs(slip) > 3) throw new Error(`After ${key} in ${liquid}: motion ${slip.toFixed(1)} degrees off the heading`);
    if (!inLiquid()) throw new Error(`Truck left the ${liquid} while steering`);
    checks.push(`${liquid}: ${key} turned the truck ${turned.toFixed(1)} degrees in 12 ticks; ` +
      `then moving ${slip.toFixed(1)} degrees off its new heading`);
  }

  const speeds = [];
  let last = truck.location;
  await drive(driver, 60, {
    forward: 0,
    onTick: () => {
      speeds.push(horizontal(truck.location, last));
      last = truck.location;
      return false;
    },
  });
  // Per-tick distance in a liquid is noisy (lava: one tick can cover 0.14 blocks more than the
  // one before while the commanded coast speed falls), so the decay is judged on 5-tick means.
  const trace = JSON.stringify(speeds.map(speed => +speed.toFixed(3)));
  const means = [];
  for (let i = 0; i + 5 <= speeds.length; i += 5) means.push(speeds.slice(i, i + 5).reduce((a, b) => a + b, 0) / 5);
  const stopped = means.findIndex(mean => mean < 0.01);
  if (stopped < 0) throw new Error(`Truck did not stop within 60 ticks of releasing input in ${liquid}: ${trace}`);
  for (let i = 1; i <= stopped; i++) {
    if (!(means[i] < means[i - 1])) throw new Error(`Released input in ${liquid} still pushed the truck: ${trace}`);
  }
  if (means.slice(stopped).some(mean => mean >= 0.01)) throw new Error(`Truck moved again after stopping in ${liquid}: ${trace}`);
  checks.push(`${liquid}: released at ${speeds[0].toFixed(2)} blocks/tick; 5-tick mean speed fell every window ` +
    `(${means.slice(0, stopped + 1).map(mean => mean.toFixed(3)).join(" > ")}) and stayed below 0.01 from tick ${stopped * 5}`);
  if (riders(truck)[0]?.id !== driver.id) throw new Error(`Driver lost the seat in ${liquid}`);
  return checks;
}

async function liquid_start_water(context) {
  return liquid_from_rest(context, "water");
}

async function liquid_start_lava(context) {
  const { driver } = context;
  const checks = await liquid_from_rest(context, "lava");
  if (health(driver) !== PLAYER_MAX_HEALTH || driver.getComponent("minecraft:onfire")) {
    throw new Error(`Rider not shielded in lava: health ${health(driver)}, on fire ${Boolean(driver.getComponent("minecraft:onfire"))}`);
  }
  checks.push(`lava: rider at ${PLAYER_MAX_HEALTH}/${PLAYER_MAX_HEALTH} health and not burning`);
  return checks;
}

// Shoreline Step-Up out of water and lava onto banks flush with, 1 and 2 blocks above the
// surface (bank height counts above the liquid surface), without a jump: up on the bank within
// 20 ticks (1 s) of reaching it, never more than 0.5 above its top (climbed, not launched).
async function shoreline_step(context) {
  const checks = [];
  for (const liquid of ["water", "lava"]) {
    for (const height of [0, 1, 2]) {
      checks.push(await climbShore(context, liquid, `${liquid}, bank ${height} above the surface`, height,
        () => buildShore(context.dimension, context.origin, liquid, height)));
    }
  }
  return checks;
}

// Drive out of the liquid at the bank that build() makes, whose highest part in the truck's way is `height` above
// the surface, and check the climb. Returns the passed check.
async function climbShore({ dimension, origin, driver, run }, liquid, label, height, build) {
  park(driver, origin);
  resetArena(dimension, origin);
  await wait(5);
  build();
  const truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  let topY = -Infinity;
  let contact;
  let up;
  const trace = [];
  await drive(driver, 160, {
    onTick: tick => {
      const z = truck.location.z - origin.z;
      const y = truck.location.y - GROUND_Y;
      if (z > 35) trace.push([tick, +z.toFixed(2), +y.toFixed(2)]);
      // Reaching the bank: the truck's 2.25-wide box at the face (z 40.5), or already lifting.
      if (contact === undefined && z > 33 && (z >= 39.3 || y > 0.05)) contact = tick;
      if (up === undefined && z > 40.6 && y >= height - 0.1) up = tick;
      if (contact !== undefined) topY = Math.max(topY, y);
      return z > 55;
    },
  });
  const fail = message => new Error(`${label}: ${message} [tick, z, y] ${JSON.stringify(trace.slice(0, 40))}`);
  if (contact === undefined || up === undefined) throw fail(`never got up on the bank (contact ${contact}, up ${up})`);
  const ticks = up - contact;
  const peak = topY - height;
  if (ticks > 20) throw fail(`took ${ticks} ticks from reaching the bank to being on it`);
  if (peak > 0.5) throw fail(`launched to +${peak.toFixed(2)} over the bank top`);
  if (truck.location.z - origin.z < 55) throw fail("did not drive on along the bank");
  if (riders(truck)[0]?.id !== driver.id) throw new Error(`${label}: driver lost the seat`);
  if (health(driver) !== PLAYER_MAX_HEALTH) throw new Error(`${label}: rider hurt, health ${health(driver)}`);
  truck.remove();
  return `${label}: on the bank ${ticks} ticks after reaching it, peak +${peak.toFixed(2)} over its top; rider unhurt`;
}

// Banks whose height varies across the truck's width (#51): it climbs to the highest part in its way, up to 2 above
// the surface. The truck is 2.25 wide and drives down the middle, so a third of it meets the side part.
async function shoreline_uneven(context, liquid) {
  const { dimension, origin } = context;
  const checks = [];
  const failures = [];
  const bank = (middle, side, sign) => () => {
    buildShore(dimension, origin, liquid, middle);
    const [near, far] = sign > 0 ? [1, 5] : [-5, -1];
    fill(dimension, at(origin, near, 41), at(origin, far, 79, GROUND_Y + 3), "air");
    if (side > 0) fill(dimension, at(origin, near, 41), at(origin, far, 79, GROUND_Y + side - 1), "stone");
  };
  for (const [sign, hand] of [[1, "left"], [-1, "right"]]) {
    for (const [middle, side] of [[1, 2], [0, 1], [0, 2], [2, 1]]) {
      const label = `${liquid}, bank ${middle} above the surface with ${side} on the ${hand}`;
      try {
        checks.push(await climbShore(context, liquid, label, Math.max(middle, side), bank(middle, side, sign)));
      } catch (error) {
        failures.push(String(error));
      }
    }
  }
  // The higher part starts a block further back: the truck meets it only once the climb has begun.
  const stepped = `${liquid}, bank flush with the surface with 2 above on the left from a block further back`;
  try {
    checks.push(await climbShore(context, liquid, stepped, 2, () => {
      bank(0, 2, 1)();
      fill(dimension, at(origin, 1, 41), at(origin, 5, 41, GROUND_Y + 1), "air");
    }));
  } catch (error) {
    failures.push(String(error));
  }
  try {
    checks.push(await climbSlantedShore(context, liquid));
  } catch (error) {
    failures.push(String(error));
  }
  // Grass on a bank does not make it higher (at 2 above the surface, one more block would be a wall).
  const label = `${liquid}, bank 2 above the surface with short grass on it`;
  try {
    checks.push(await climbShore(context, liquid, label, 2, () => {
      buildShore(dimension, origin, liquid, 2);
      fill(dimension, at(origin, -5, 41, GROUND_Y + 1), at(origin, 5, 79, GROUND_Y + 1), "grass_block");
      fill(dimension, at(origin, -5, 41, GROUND_Y + 2), at(origin, 5, 79, GROUND_Y + 2), "short_grass");
    }));
  } catch (error) {
    failures.push(String(error));
  }
  if (failures.length) throw new Error(`${failures.length} banks not climbed: ${failures.map(f => f.slice(0, 260)).join(" || ")} || passed: ${checks.join(" | ")}`);
  return checks;
}

// A bank 2 above the surface whose face runs at a slant, met at a sharper one: the truck slides along it while it
// climbs, and must be held up until it is over the bank rather than fall back in and start again.
async function climbSlantedShore({ dimension, origin, driver, run }, liquid) {
  const label = `${liquid}, slanted bank 2 above the surface`;
  park(driver, origin);
  resetArena(dimension, origin);
  await wait(5);
  fill(dimension, at(origin, -11, 24, GROUND_Y - 3), at(origin, 11, 50, GROUND_Y - 1), liquid);
  for (let x = -11; x <= 11; x++) {
    fill(dimension, at(origin, x, 40 + Math.round(x * Math.tan(Math.PI / 12)), GROUND_Y - 3), at(origin, x, 79, GROUND_Y + 1), "stone");
  }
  // The truck starts out in the pool; the driver gets in from a pier, not out of the lava.
  const pier = at(origin, -10, 30);
  fill(dimension, { ...pier, y: GROUND_Y - 3 }, { ...pier, y: GROUND_Y - 1 }, "stone");
  const truck = spawnTruck(dimension, run, at(origin, -8, 31, GROUND_Y - 0.4), -50);
  await wait(10);
  await board(driver, truck, 0, pier);
  let lifted;
  let up;
  let fellBack = 0;
  const trace = [];
  await drive(driver, 120, {
    onTick: tick => {
      const { x, y, z } = truck.location;
      const height = y - GROUND_Y;
      if (lifted === undefined && height > 0.3) lifted = tick;
      if (lifted === undefined) return false;
      trace.push([tick, +(x - origin.x).toFixed(1), +(z - origin.z).toFixed(1), +height.toFixed(2)]);
      if (height < 0) fellBack++;
      if (height > 1.9 && truck.isOnGround) up ??= tick;
      return up !== undefined && tick > up + 3;
    },
  });
  if (up === undefined || up - lifted > 25 || fellBack) {
    throw new Error(`${label}: up ${up === undefined ? "never" : `${up - lifted} ticks after the lift began`}, ${fellBack} ticks back in the liquid [tick, x, z, y] ${JSON.stringify(trace.filter((_, i) => i % 3 === 0).slice(0, 30))}`);
  }
  if (health(driver) !== PLAYER_MAX_HEALTH) throw new Error(`${label}: rider hurt, health ${health(driver)}`);
  truck.remove();
  return `${label}: on the bank ${up - lifted} ticks after the lift began, never back in the liquid; rider unhurt`;
}

async function shoreline_uneven_water(context) {
  return shoreline_uneven(context, "water");
}

async function shoreline_uneven_lava(context) {
  return shoreline_uneven(context, "lava");
}

// A continuous wall 3 blocks above the liquid surface is not a shoreline: driving into it from
// water or lava never lifts the truck, which stays afloat against it.
async function shoreline_wall({ dimension, origin, driver, run }) {
  const checks = [];
  const height = 3;
  // The whole bank 3 above the surface, or only a side part of a bank 1 above it, which still blocks the truck.
  for (const [liquid, side] of [["water"], ["lava"], ["water", 1], ["water", -1], ["lava", 1]]) {
    park(driver, origin);
    resetArena(dimension, origin);
    await wait(5);
    buildShore(dimension, origin, liquid, height);
    if (side) fill(dimension, at(origin, side > 0 ? -5 : 0, 41, GROUND_Y + 1), at(origin, side > 0 ? 0 : 5, 79, GROUND_Y + 2), "air");
    const truck = spawnTruck(dimension, run, at(origin, 0, 2));
    await wait(10);
    await board(driver, truck, 0);
    let topY = -Infinity;
    let pushed = 0;
    await drive(driver, 100, {
      onTick: () => {
        topY = Math.max(topY, truck.location.y);
        if (truck.location.z - origin.z > 38) pushed++;
        return false;
      },
    });
    const z = truck.location.z - origin.z;
    const rise = topY - GROUND_Y;
    const floating = dimension.getBlock(truck.location)?.typeId === `minecraft:${liquid}`;
    const label = side ? `${liquid}, bank 1 above the surface with ${height} on the ${side > 0 ? "left" : "right"}` : `${liquid}, ${height}-block wall`;
    if (pushed < 20) throw new Error(`${label}: truck never drove up against the wall (z=${z.toFixed(1)})`);
    if (z > 41 || rise > 1 || !floating) {
      throw new Error(`${label}: truck climbed or left the liquid: z=${z.toFixed(1)} top +${rise.toFixed(2)} floating=${floating}`);
    }
    if (riders(truck)[0]?.id !== driver.id) throw new Error(`${label}: driver lost the seat`);
    checks.push(`${label}: driven into it for ${pushed} ticks, not climbed; truck afloat at z=${z.toFixed(1)}, ` +
      `never above +${rise.toFixed(2)}`);
    truck.remove();
  }
  return checks;
}

async function trample({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  // Parked: a mob touching the tires is unharmed.
  const parkedAt = truck.location;
  let parkedPig;
  const parkedHits = await recordTruckHits(async () => {
    parkedPig = dimension.spawnEntity("minecraft:pig", at(origin, 1.5, 2));
    parkedPig.addEffect("slowness", 200, { amplifier: 255, showParticles: false });
    await wait(30);
  });
  if (parkedHits.length) throw new Error("Parked truck damaged a mob: " + JSON.stringify(parkedHits.map(hit => [hit.cause, hit.damage])));
  if (!parkedPig.isValid || !isInContactPerimeter(parkedPig.location, truck.location, headingVector(yawOf(truck)))) {
    throw new Error("Parked truck: the pig was not at its tires after 30 ticks, so sparing it proves nothing");
  }
  checks.push(`parked truck (moved ${horizontal(truck.location, parkedAt).toFixed(3)} blocks) dealt no damage to a pig at its tires for 30 ticks`);
  truck.remove();

  // Low, medium, and high speed: each run starts from rest with a fresh pig 26 blocks ahead, so
  // the truck has reached its speed and the hit is the pig's first (bedrock-physics.md: the
  // immunity window). The pig stands 1.5 blocks to the truck's left (+X), so outward knockback
  // has a sideways component that a straight-ahead shove lacks.
  const runs = [];
  for (const forward of [0.3, 0.6, 1]) {
    park(driver, origin);
    resetArena(dimension, origin);
    const runner = spawnTruck(dimension, run, at(origin, 0, -4));
    await wait(10);
    await board(driver, runner, 0);
    const pig = dimension.spawnEntity("minecraft:pig", at(origin, 1.5, 22));
    // Slowness keeps the pig from wandering out of the truck's path; knockback still moves it.
    pig.addEffect("slowness", 200, { amplifier: 255, showParticles: false });
    let last = runner.location;
    let speed = 0;
    const hits = await recordTruckHits(async hits => {
      await drive(driver, 120, {
        forward,
        onTick: () => {
          if (hits.some(hit => hit.target.id === pig.id)) return true;
          speed = horizontal(runner.location, last);
          last = runner.location;
          return false;
        },
      });
      // Knockback is an impulse the engine applies on its next move, so it shows as displacement.
      await wait(2);
    });
    assertNoDuplicateHits(hits, `input ${forward}`);
    const hit = hits.find(entry => entry.target.id === pig.id);
    if (!hit) {
      throw new Error(`Truck at input ${forward} never trampled the pig: truck z=${(runner.location.z - origin.z).toFixed(1)}, ` +
        `pig ${pig.isValid ? `at (${(pig.location.x - origin.x).toFixed(1)}, ${(pig.location.z - origin.z).toFixed(1)})` : "gone"}`);
    }
    if (hit.cause !== EntityDamageCause.entityAttack) throw new Error(`Tire Trample hit had cause ${hit.cause}`);
    const intended = DRIVING.topSpeed * forward;
    if (Math.abs(speed - intended) > 0.15 * intended) {
      throw new Error(`Truck at input ${forward} hit at ${speed.toFixed(3)} blocks/tick, not its driven speed ${intended.toFixed(3)}`);
    }
    const outward = { x: hit.at.x - hit.truckAt.x, z: hit.at.z - hit.truckAt.z };
    if (!pig.isValid) throw new Error(`Pig vanished before its knockback could be measured (input ${forward})`);
    const v = { x: pig.location.x - hit.at.x, y: pig.location.y - hit.at.y, z: pig.location.z - hit.at.z };
    if (!(Math.sign(v.x) === Math.sign(outward.x) && v.x * outward.x + v.z * outward.z > 0 && v.y > 0)) {
      throw new Error(`Knockback at input ${forward} not outward: moved ${JSON.stringify(v)} in 2 ticks, outward ${JSON.stringify(outward)}`);
    }
    runs.push({ forward, speed, damage: hit.damage, v, outward });
    runner.remove();
  }
  for (let i = 1; i < runs.length; i++) {
    if (!(runs[i].damage > runs[i - 1].damage)) {
      throw new Error("Trample damage not strictly increasing with speed: " +
        runs.map(r => `${r.speed.toFixed(2)} b/t -> ${r.damage}`).join(", "));
    }
  }
  checks.push("trample damage rises with measured speed: " +
    runs.map(r => `input ${r.forward}: ${r.speed.toFixed(2)} blocks/tick -> ${r.damage}`).join("; "));
  checks.push("knockback throws the pig up and away from the truck (2-tick displacement for pig offset from truck): " + runs.map(r =>
    `(${r.v.x.toFixed(2)}, ${r.v.y.toFixed(2)}, ${r.v.z.toFixed(2)}) for (${r.outward.x.toFixed(2)}, ${r.outward.z.toFixed(2)})`).join("; "));

  // Exclusions: one full-speed pass through a pig (the control: Tire Trample is live), then a
  // tamed wolf, another player, and a parked truck in the truck's path.
  const bystanderPlayer = spawnPlayer("SimulatedBystander");
  park(driver, origin);
  resetArena(dimension, origin);
  const runner = spawnTruck(dimension, run, at(origin, 0, -4));
  await wait(10);
  await board(driver, runner, 0);
  const pig = dimension.spawnEntity("minecraft:pig", at(origin, 1.5, 12));
  pig.addEffect("slowness", 200, { amplifier: 255, showParticles: false });
  bystanderPlayer.teleport(at(origin, 1.5, 24));
  const wolfSpot = at(origin, -1.5, 18);
  const wolf = tamedWolf(dimension, bystanderPlayer, wolfSpot);
  const parked = spawnTruck(dimension, run, at(origin, 0, 32));
  await wait(5);
  if (horizontal(wolf.location, wolfSpot) > 1) {
    throw new Error(`Tamed wolf left its spot in the truck's path: now ${horizontal(wolf.location, wolfSpot).toFixed(2)} blocks away`);
  }
  const bystanders = [
    { label: "tamed wolf", entity: wolf, before: health(wolf), closest: Infinity },
    { label: "bystander player", entity: bystanderPlayer, before: health(bystanderPlayer), closest: Infinity },
    { label: "parked truck", entity: parked, before: health(parked), closest: Infinity },
  ];
  const hits = await recordTruckHits(async () => {
    await drive(driver, 80, {
      onTick: () => {
        for (const bystander of bystanders) {
          if (bystander.entity.isValid) bystander.closest = Math.min(bystander.closest, horizontal(runner.location, bystander.entity.location));
        }
        return runner.location.z > origin.z + 29;
      },
    });
    await wait(4);
  });
  assertNoDuplicateHits(hits, "exclusion pass");
  if (!hits.some(hit => hit.target.id === pig.id && hit.cause === EntityDamageCause.entityAttack)) {
    throw new Error("Exclusion pass: the control pig was not trampled, so the pass proves nothing");
  }
  const harm = bystanderHarm(hits, bystanders);
  if (harm.length) throw new Error(`Tire Trample hurt a protected bystander: ${harm.join("; ")}`);
  // Spared only counts if within reach: the wolf and the player in the truck's 2.25-wide path
  // (pig hits land at 1.5 off center), the parked truck in a collision (2.25 apart).
  for (const { label, closest } of bystanders) {
    const reach = label === "parked truck" ? 2.6 : 1.6;
    if (!(closest <= reach)) throw new Error(`Exclusion pass: truck came no closer than ${closest.toFixed(2)} blocks to the ${label}`);
  }
  checks.push("full-speed pass: trampled the control pig, then drove through a tamed wolf, another player, and into a parked truck " +
    `(closest ${bystanders.map(b => b.closest.toFixed(2)).join(", ")} blocks) with no hit and no health lost`);
  checks.push(`no target hit twice by a truck within ${HIT_COOLDOWN_TICKS} ticks in the full-speed pass, ` +
    "nor within the 2 ticks recorded after each speed run's hit");
  return checks;
}

// The truck leaves projectiles, dropped items and experience orbs alone (#24, #59). Each pass runs twice, without and
// with the truck, and compares where everything went; a pig in the same place shows the truck was hitting things.
// The truck is pushed or dropped with nobody in it: a rider would draw the orbs in and pick the item up.

async function spares_projectiles({ dimension, origin, driver, run, spawnPlayer }) {
  const thrower = spawnPlayer("SimulatedThrower");
  await wait(10);
  const spot = (dx, dz) => at(origin, dx, dz, GROUND_Y + 0.2);
  // The engine does not let a script spawn a trident, so a player throws one from 5 blocks away. It must be drawn
  // from a hotbar slot: useItem on a loose stack throws nothing (run eba91d97).
  const throwTrident = async (dx, dz) => {
    thrower.teleport(at(origin, dx, dz - 5));
    await wait(3);
    thrower.lookAtLocation(spot(dx, dz));
    thrower.setItem(new ItemStack("minecraft:trident", 1), 0, true);
    await wait(3);
    thrower.useItemInSlot(0);
    await wait(20);
    thrower.stopUsingItem();
    await wait(12);
    const [trident] = dimension.getEntities({ type: "minecraft:thrown_trident" });
    if (!trident) throw new Error("the simulated player threw no trident");
    return trident;
  };

  const pass = async (kind, withTruck) => {
    park(driver, origin);
    resetArena(dimension, origin);
    const landing = kind === "land";
    // Lying on the ground under the truck: it drives over them, or lands on them.
    const lane = landing ? [[0.6, 20], [0.6, 20.8], [-0.6, 20], [-0.6, 20.8]] : [[0.6, 20], [0.6, 23], [-0.6, 20], [-0.6, 23]];
    const things = {};
    things.thrown_trident = await throwTrident(...lane[0]);
    park(thrower, origin);
    things.arrow = dimension.spawnEntity("minecraft:arrow", spot(...lane[1]));
    things.item = dimension.spawnItem(new ItemStack("minecraft:diamond", 1), spot(...lane[2]));
    things.xp_orb = dimension.spawnEntity("minecraft:xp_orb", spot(...lane[3]));
    things.item.clearVelocity();
    things.xp_orb.clearVelocity();
    const pig = withTruck ? dimension.spawnEntity("minecraft:pig", at(origin, landing ? 0.5 : 1.5, landing ? 22.3 : 26)) : undefined;
    pig?.addEffect("slowness", 400, { amplifier: 255, showParticles: false });
    await wait(30);
    const before = Object.fromEntries(Object.entries(things).map(([name, e]) => [name, e.isValid ? { ...e.location } : undefined]));
    for (const [name, location] of Object.entries(before)) if (!location) throw new Error(`${kind}: the ${name} was gone before the pass`);
    const truck = withTruck ? spawnTruck(dimension, run, landing ? at(origin, 0, 20, GROUND_Y + 4) : at(origin, 0, 12)) : undefined;
    const paths = {};
    const reached = new Set();
    // The snowball flies by within the tires' or the Crush Stomp's reach; the rest end up under the truck's body.
    const inReach = (name, location) => {
      if (name !== "snowball") {
        return Math.max(Math.abs(location.x - truck.location.x), Math.abs(location.z - truck.location.z)) < TRUCK_WIDTH / 2
          && truck.location.y < GROUND_Y + 0.1;
      }
      return landing ? horizontal(location, truck.location) < CRUSH_STOMP_RADIUS : isInContactPerimeter(location, truck.location, { x: 0, z: 1 });
    };
    const hits = await recordTruckHits(async () => {
      for (let tick = 0; tick < 30; tick++) {
        // In flight beside the truck as it goes by or lands.
        if (tick === (landing ? 5 : 3)) {
          const ball = dimension.spawnEntity("minecraft:snowball", at(origin, landing ? -1 : 1.6, landing ? 22 : 18, GROUND_Y + 0.8));
          ball.clearVelocity();
          ball.applyImpulse({ x: 0, y: 0.35, z: 0 });
          things.snowball = ball;
        }
        if (truck && !landing) truck.applyImpulse({ x: 0, y: 0, z: 1 / groundRetention("minecraft:grass_block") - truck.getVelocity().z });
        await wait(1);
        for (const [name, e] of Object.entries(things)) {
          (paths[name] ??= []).push(e.isValid ? { ...e.location } : undefined);
          if (truck && e.isValid && inReach(name, e.location)) reached.add(name);
        }
      }
    });
    const result = { before, paths, hits, trident: things.thrown_trident, pigHit: pig && hits.some(hit => hit.target.id === pig.id) };
    if (truck && (landing ? truck.location.y > GROUND_Y + 0.1 : truck.location.z - origin.z < 30)) throw new Error(`${kind}: the truck did not complete the pass (${JSON.stringify(truck.location)})`);
    const missed = Object.keys(things).filter(name => truck && !reached.has(name));
    if (missed.length) throw new Error(`${kind}: ${missed.join(", ")} never came under or beside the truck, so sparing it proves nothing`);
    truck?.remove();
    return result;
  };

  const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const checks = [];
  const touched = [];
  for (const [kind, label] of [["drive", "driven over at 1 block/tick"], ["land", "landed on from 4 blocks"]]) {
    const alone = await pass(kind, false);
    const beside = await pass(kind, true);
    if (!beside.pigHit) throw new Error(`${label}: the pig in the same place was not hit, so sparing the rest proves nothing`);
    const strays = [];
    for (const name of Object.keys(alone.paths)) {
      // Each thing's movement from where it lay (or was tossed), tick by tick, against the pass without a truck.
      const moves = ({ before, paths }) => paths[name].map(p => p && apart(p, before[name] ?? paths[name][0]));
      const [a, b] = [moves(alone), moves(beside)];
      const stray = Math.max(0, ...a.map((move, i) => (move === undefined || b[i] === undefined ? 0 : Math.abs(move - b[i]))));
      strays.push(`${name} ${stray.toFixed(2)}`);
      if (stray > 0.3) touched.push(`${label}: ${name} pushed ${stray.toFixed(2)} blocks off`);
      const lost = a.findIndex((move, i) => move !== undefined && b[i] === undefined);
      if (lost >= 0) touched.push(`${label}: ${name} gone ${lost} ticks into the pass`);
    }
    const hurt = beside.hits.filter(hit => hit.typeId !== "minecraft:pig").map(hit => `${hit.typeId} ${hit.damage}`);
    if (hurt.length) touched.push(`${label}: hurt ${hurt.join(", ")}`);
    checks.push(`${label}: a pig is hit; blocks moved because of the truck: ${strays.join(", ")}`);
    if (beside.trident.isValid) {
      thrower.teleport(beside.trident.location);
      await wait(10);
      const inventory = thrower.getComponent("minecraft:inventory").container;
      const slots = Array.from({ length: inventory.size }, (_, i) => inventory.getItem(i)?.typeId);
      if (!slots.includes("minecraft:trident")) touched.push(`${label}: the trident could not be picked up again`);
      else checks.push(`${label}: the trident can be picked up afterwards`);
      inventory.clearAll();
    }
  }
  if (touched.length) throw new Error(`${touched.join("; ")} | ${checks.join(" | ")}`);
  return checks;
}

// A fresh truck at truckZ facing +Z with the driver aboard, and a fresh mob at mobAt that keeps still.
// boost gives the mob 100 more health, to outlive hits that would kill it; ground replaces the grass.
async function truckAndMob({ dimension, origin, driver, run }, typeId, truckZ, mobAt, { boost = false, ground } = {}) {
  park(driver, origin);
  resetArena(dimension, origin);
  if (ground) fill(dimension, at(origin, -5, -6, GROUND_Y - 1), at(origin, 5, 40, GROUND_Y - 1), ground);
  const truck = spawnTruck(dimension, run, at(origin, 0, truckZ));
  await wait(10);
  await board(driver, truck, 0);
  const mob = dimension.spawnEntity(typeId, at(origin, mobAt.x ?? 0, mobAt.z));
  // Slowness keeps the mob where it is put; a shove still moves it (as in trample).
  mob.addEffect("slowness", 400, { amplifier: 255, showParticles: false });
  if (boost) mob.addEffect("health_boost", 400, { amplifier: 24, showParticles: false });
  await wait(2);
  mob.getComponent("minecraft:health").resetToMaxValue();
  return { truck, mob, mobHealth: () => (mob.isValid ? Math.max(0, health(mob)) : 0) };
}

// Hold one input for up to maxTicks, or until `after` ticks past the first hit on the mob. Blocks are
// measured along the way the input drives. What the truck covers once the mob is dead is not counted:
// nothing is left to stop it.
async function driveAtMob({ origin, driver }, { truck, mob, mobHealth }, label, { forward, after = Infinity, maxTicks = 200 }) {
  const way = Math.sign(forward);
  const start = truck.location;
  const startHealth = mobHealth();
  const driverHealth = health(driver);
  const trace = [];   // [ticks since the hit, truck z, blocks moved, mob z, mob health]
  let last = start;
  let approach = 0;   // blocks covered in the last tick before the hit
  let impact;         // truck and mob z, and the ground, on the tick of the first hit
  let covered = 0;    // from the hit until the end, or the mob's death
  const hits = await recordTruckHits(async hits => {
    await drive(driver, maxTicks, {
      forward,
      onTick: () => {
        const now = truck.location;
        const step = (now.z - last.z) * way;
        last = now;
        const hit = hits.find(h => h.target.id === mob.id);
        if (!hit) {
          approach = step;
          return false;
        }
        impact ??= {
          truckZ: hit.truckAt.z, mobZ: hit.at.z, tick: hit.tick,
          ground: truck.dimension.getBlock({ ...hit.truckAt, y: GROUND_Y - 1 })?.typeId,
        };
        const since = system.currentTick - impact.tick;
        if (mobHealth() > 0) covered = (now.z - impact.truckZ) * way;
        trace.push([since, +(now.z - origin.z).toFixed(2), +step.toFixed(3),
          mob.isValid ? +(mob.location.z - origin.z).toFixed(2) : null, mobHealth()]);
        return since >= after;
      },
    });
  });
  if (riders(truck)[0]?.id !== driver.id) throw new Error(`${label}: the driver lost the seat, so the input was not held`);
  assertNoDuplicateHits(hits, label);
  const mobHits = hits.filter(h => h.target.id === mob.id);
  const steps = trace.filter(([since]) => since >= 1).map(([, , step]) => step);
  const shoved = trace.find(([since]) => since === 2)?.[3];
  const result = {
    label, trace, approach, covered, mobHits, moved: (truck.location.z - start.z) * way, healthLeft: mobHealth(),
    ground: impact?.ground, damage: mobHits[0]?.damage,
    slowest: Math.min(...steps.slice(0, 6)),
    // The fastest the truck went once the halt had settled.
    crept: Math.max(...steps.slice(3).map(Math.abs)),
    shove: shoved == null ? undefined : (shoved - (impact.mobZ - origin.z)) * way,
  };
  result.summary = `${label}: moved ${result.moved.toFixed(2)}` + (impact ? `; hit on ${impact.ground} at ${approach.toFixed(3)} blocks/tick, ` +
    `slowest of the next 6 ticks ${result.slowest.toFixed(3)}, fastest from the 4th on ${result.crept.toFixed(3)}, ` +
    `covered ${covered.toFixed(2)} with the mob alive, mob moved ${result.shove?.toFixed(2)} in 2 ticks` : "; no hit") +
    `, mob health ${startHealth} -> ${result.healthLeft}, hits [tick, damage] ` +
    `${JSON.stringify(mobHits.map(h => [h.tick - mobHits[0].tick, h.damage]))}, driver lost ${driverHealth - health(driver)}`;
  return result;
}

// Heavy collisions (ADR-0009 point 2): an iron golem or a warden halts a low-speed truck and holds it,
// refusing the gear that hit it, and is shoved and crushed at ramming speed. The input stays held
// throughout, as a player's key would.
async function heavy_collision(context) {
  const { driver } = context;
  // A warden within reach strikes the driver (16 of 20 health in run 7bc5023a). A dead driver holds no key,
  // so the driver takes no damage here; the effect goes with the scenario.
  driver.addEffect("resistance", 6000, { amplifier: 4, showParticles: false });
  try {
    return await heavyCollisionCases(context);
  } finally {
    driver.removeEffect("resistance");
  }
}

async function heavyCollisionCases(context) {
  const HELD_TICKS = 40;
  const ICE_TICKS = 80;
  const failures = [];
  const seen = [];
  const report = (result, problems) => {
    seen.push(result.summary);
    const failed = Object.entries(problems).filter(([, wrong]) => wrong).map(([problem]) => problem);
    if (failed.length) {
      failures.push(`${result.label}: ${failed.join("; ")}; [tick, truck z, moved, mob z, mob health] ${JSON.stringify(result.trace)}`);
    }
  };
  const heldProblems = result => ({
    "not a low-speed hit": !(result.approach > 0.15 && result.approach <= HEAVY_RAM_SPEED),
    "the mob did not stop the truck on impact": !(result.slowest <= 0.02),
    "the held truck kept moving": !(result.crept <= 0.02),
    "the truck kept advancing after the halt": !(result.covered <= 0.1),
    "the held truck hit the mob again": result.mobHits.length !== 1,
    "the mob died, so nothing held the truck": result.healthLeft <= 0,
  });
  // What only heavy handling does. Ordinary Tire Trample leaves the truck's speed alone, deals 3/4 of the
  // damage, and threw a warden 2.78 blocks in 2 ticks (run c8f3d634, heavy handling off).
  const ramProblems = result => ({
    "not a ramming-speed hit": !(result.approach > HEAVY_RAM_SPEED),
    "the mob stopped a ramming truck": !(result.slowest > 0.2),
    "ramming a heavy mob cost the truck no speed": !(result.slowest < 0.95 * result.approach),
    "the mob was not crushed": !(result.damage >= HEAVY_RAM_MIN_DAMAGE && result.damage > 1.2 * calculateTrampleDamage(result.approach)),
    // The engine does not move a mob the hit kills outright, so only a survivor shows the shove.
    "the mob was not shoved ahead of the truck": result.healthLeft > 0 && !(result.shove > 0.5 && result.shove < 2),
  });

  // Within 15% of the driven top speed, as trample checks its speeds.
  const atTopSpeed = result => Math.abs(result.approach - DRIVING.topSpeed) <= 0.15 * DRIVING.topSpeed;

  // Control: an ordinary mob in the same spot at the same speed does not stop the truck.
  const pig = await truckAndMob(context, "minecraft:pig", -4, { z: 8 }, { boost: true });
  const control = await driveAtMob(context, pig, "pig at input 0.25", { forward: 0.25, after: HELD_TICKS });
  report(control, {
    "not a low-speed hit": !(control.approach <= HEAVY_RAM_SPEED),
    "an ordinary mob slowed the truck": !(control.slowest >= 0.2),
    "an ordinary mob stopped the truck": !(control.covered >= 8),
  });

  for (const typeId of ["minecraft:iron_golem", "minecraft:warden"]) {
    const name = typeId.replace("minecraft:", "");
    // A light touch on the stick, driven 0.290 blocks/tick, and full input (a keyboard's W) from a
    // run-up of about a block, which is still under HEAVY_RAM_SPEED at the hit.
    for (const [forward, mobZ] of [[0.25, 8], [1, 0.4]]) {
      const scene = await truckAndMob(context, typeId, -4, { z: mobZ });
      const held = await driveAtMob(context, scene, `${name} at input ${forward}`, { forward, after: HELD_TICKS });
      report(held, heldProblems(held));
      if (forward < 1) continue;
      // Reversing leaves the hold, and the run-up it gives rams the same mob: the hold, not the mob's
      // body or a lost input, is what stopped the truck.
      const away = await driveAtMob(context, scene, `${name}: S from the hold`, { forward: -1, maxTicks: 20 });
      report(away, {
        "S did not back the truck away": !(away.moved > 3),
        "backing away hit the mob": away.mobHits.length > 0,
      });
      const ram = await driveAtMob(context, scene, `${name}: W after the run-up`, { forward: 1, after: 10 });
      report(ram, { ...ramProblems(ram), "the hold came back": !(ram.moved > 6) });
    }

    // From far enough away to reach top speed.
    const topSpeed = await truckAndMob(context, typeId, -4, { z: 26 });
    const crush = await driveAtMob(context, topSpeed, `${name} at top speed`, { forward: 1, after: 10 });
    report(crush, {
      ...ramProblems(crush),
      "not a top-speed hit": !atTopSpeed(crush),
      "a golem survived a top-speed hit": typeId === "minecraft:iron_golem" && crush.healthLeft > 0,
      "the warden did not survive, so its shove was not measured": typeId === "minecraft:warden" && crush.healthLeft <= 0,
    });
  }

  // The engine does not move a golem killed outright, so one with health to spare shows its shove.
  const tough = await truckAndMob(context, "minecraft:iron_golem", -4, { z: 26 }, { boost: true });
  const shove = await driveAtMob(context, tough, "iron_golem with 200 health at top speed", { forward: 1, after: 10 });
  report(shove, {
    ...ramProblems(shove),
    "not a top-speed hit": !atTopSpeed(shove),
    "the golem did not survive, so its shove was not measured": shove.healthLeft <= 0,
  });

  // Ice barely slows a truck, so any push left after the halt slides it out of the hold and it hits again
  // (run 351b82e0: 6 hits in 80 ticks).
  const ice = await truckAndMob(context, "minecraft:iron_golem", -4, { z: 8 }, { ground: "ice" });
  const iced = await driveAtMob(context, ice, "iron_golem on ice", { forward: 0.25, after: ICE_TICKS });
  report(iced, { ...heldProblems(iced), "the truck was not on ice": iced.ground !== "minecraft:ice" });

  // Off center by 1.7, a golem (1.4 wide) still overlaps the 2.25-wide path of the truck by 0.125.
  const edge = await truckAndMob(context, "minecraft:iron_golem", -4, { x: 1.7, z: 8 });
  const clipped = await driveAtMob(context, edge, "iron_golem off center", { forward: 0.25, after: HELD_TICKS });
  report(clipped, heldProblems(clipped));

  // Backing into a heavy mob refuses S the same way and leaves W free.
  const behind = await truckAndMob(context, "minecraft:iron_golem", 10, { z: 5.6 });
  const backed = await driveAtMob(context, behind, "iron_golem behind, S held", { forward: -1, after: HELD_TICKS });
  report(backed, heldProblems(backed));
  const off = await driveAtMob(context, behind, "iron_golem behind, W from the hold", { forward: 1, maxTicks: 20 });
  report(off, { "W did not drive the truck away": !(off.moved > 5) });

  // A heavy mob beside the truck, near enough to be hit at a halting speed, does not pin it.
  const beside = await truckAndMob(context, "minecraft:iron_golem", 4, { x: 2.3, z: 4 });
  const past = await driveAtMob(context, beside, "iron_golem beside, W held", { forward: 1, maxTicks: 20 });
  report(past, {
    "the truck never hit the mob, so passing it proves nothing": past.mobHits.length === 0,
    "not a low-speed hit": !(past.approach <= HEAVY_RAM_SPEED),
    "a mob beside the truck pinned it": !(past.moved > 5),
  });

  if (failures.length) throw new Error(`${failures.join(" || ")} || ALL: ${seen.join(" | ")}`);
  return seen;
}

async function demolition({ dimension, origin, driver, run }) {
  const checks = [];
  // Parked beside planks: wood survives without momentum.
  fill(dimension, at(origin, -1, 5), at(origin, 1, 5, GROUND_Y + 1), "oak_planks");
  const truck = spawnTruck(dimension, run, at(origin, 0, 3));
  await wait(10);
  await board(driver, truck, 0);
  await wait(30);
  if (dimension.getBlock(at(origin, 0, 5)).typeId !== "minecraft:oak_planks") throw new Error("Parked truck demolished wood");
  // The planks' face is 4.5 blocks out.
  const gap = origin.z + 4.5 - (truck.location.z + TRUCK_WIDTH / 2);
  if (gap > 0.5) throw new Error(`Parked truck stood ${gap.toFixed(2)} blocks short of the planks, so leaving them proves nothing`);
  checks.push(`parked truck leaves wood intact (front ${gap.toFixed(2)} blocks from the planks)`);
  // Driven through a plank wall and a glass wall; stone stays.
  fill(dimension, at(origin, -2, 12), at(origin, 2, 12, GROUND_Y + 1), "oak_planks");
  fill(dimension, at(origin, -2, 20), at(origin, 2, 20, GROUND_Y + 1), "glass");
  fill(dimension, at(origin, 4, 12), at(origin, 4, 20, GROUND_Y + 1), "stone");
  truck.teleport(at(origin, 0, 1));
  await wait(5);
  await drive(driver, 50, { onTick: () => truck.location.z > origin.z + 26 });
  const plank = dimension.getBlock(at(origin, 0, 12)).typeId;
  const glass = dimension.getBlock(at(origin, 0, 20)).typeId;
  if (plank !== "minecraft:air" || glass !== "minecraft:air") throw new Error(`Wood Demolition failed: plank=${plank} glass=${glass}`);
  if (truck.location.z < origin.z + 22) throw new Error("Truck did not drive through the demolished walls");
  if (dimension.getBlock(at(origin, 4, 12)).typeId !== "minecraft:stone") throw new Error("Demolition destroyed stone");
  checks.push("driving through plank and glass walls demolishes them; stone untouched");
  truck.remove();

  // Slabs across the truck's path at speed (#54): stone-like and wool ones survive, a wooden one breaks.
  park(driver, origin);
  resetArena(dimension, origin);
  const slabs = [[14, "tuff_slab", true], [22, "white_wool_slab", true], [30, "oak_slab", false]];
  for (const [z, slab] of slabs) fill(dimension, at(origin, -2, z), at(origin, 2, z), slab);
  const crosser = spawnTruck(dimension, run, at(origin, 0, -4));
  await wait(10);
  await board(driver, crosser, 0);
  let slowest = Infinity;
  let last = crosser.location;
  await drive(driver, 80, {
    onTick: () => {
      const moved = horizontal(crosser.location, last);
      last = crosser.location;
      const z = last.z - origin.z;
      if (z > 10 && z < 32) slowest = Math.min(slowest, moved);
      return z > 36;
    },
  });
  if (last.z - origin.z < 34) throw new Error(`Truck did not cross the slabs: z ${(last.z - origin.z).toFixed(1)}`);
  // Below the threshold no slab would break, and the survivors would prove nothing.
  if (slowest <= WOOD_MOMENTUM_THRESHOLD) throw new Error(`Truck slowed to ${slowest.toFixed(2)} blocks/tick among the slabs, too slow to demolish anything`);
  for (const [z, slab, survives] of slabs) {
    const left = [-2, -1, 0, 1, 2].filter(x => dimension.getBlock(at(origin, x, z)).typeId === `minecraft:${slab}`).length;
    if (survives && left !== 5) throw new Error(`Driving over ${slab} broke ${5 - left} of 5`);
    if (!survives && dimension.getBlock(at(origin, 0, z)).typeId !== "minecraft:air") throw new Error(`${slab} in the truck's path did not break`);
  }
  checks.push(`at ${slowest.toFixed(2)} blocks/tick or more, tuff and wool slabs in the truck's path survive and an oak slab breaks`);
  return checks;
}

// Wood Demolition clears what stands in front of the truck, not the road under it (#55, ADR-0009). Each lane is a
// floor the truck spawns on, with rows across it that must break or stay.
const PLANK_WALL = { block: "oak_planks", tall: 2 };
const LANES = [
  {
    label: "oak slab road", road: "oak_slab", restY: 0.5,
    rows: [
      { z: 24, y: 1, ...PLANK_WALL }, { z: 32, y: 1, block: "oak_fence" },
      { z: 40, y: 0, ...PLANK_WALL }, { z: 48, y: 0, block: "oak_fence" },
    ],
  },
  { label: "closed oak trapdoor road", road: "trapdoor", restY: 0.1825, rows: [] },
  {
    label: "carpeted floor", road: "white_carpet", restY: 0.0625,
    rows: [{ z: 24, y: 0, ...PLANK_WALL }, { z: 32, y: 0, block: "oak_fence" }],
  },
  {
    label: "full-height ground", restY: 0,
    rows: [{ z: 20, y: 0, block: "oak_slab" }, { z: 30, y: 0, block: "oak_stairs" }, { z: 40, y: 0, block: "oak_fence" }],
  },
];

async function road_surface({ dimension, origin, driver, run }) {
  const checks = [];
  const wrong = [];
  const across = [-2, -1, 0, 1, 2];
  const typeAt = (x, z, y) => dimension.getBlock(at(origin, x, z, GROUND_Y + y)).typeId.replace("minecraft:", "");
  for (const { label, road, restY, rows } of LANES) {
    park(driver, origin);
    resetArena(dimension, origin);
    const end = 56;
    if (road) for (const z of [-5, 26]) fill(dimension, at(origin, -3, z), at(origin, 3, Math.min(z + 30, end + 8)), road);
    for (const { z, y, block, tall = 1 } of rows) {
      fill(dimension, at(origin, -2, z, GROUND_Y + y), at(origin, 2, z, GROUND_Y + y + tall - 1), block);
    }
    const truck = spawnTruck(dimension, run, at(origin, 0, -3, GROUND_Y + restY));
    await wait(10);
    if (Math.abs(truck.location.y - GROUND_Y - restY) > 0.01) throw new Error(`${label}: truck rests at ${(truck.location.y - GROUND_Y).toFixed(3)}, not on the surface at ${restY}`);
    await board(driver, truck, 0, at(origin, -2, -3, GROUND_Y + 1));
    let last = truck.location;
    let slowest = Infinity;
    await drive(driver, 120, {
      onTick: () => {
        const moved = horizontal(truck.location, last);
        last = truck.location;
        if (last.z - origin.z > 6 && last.z - origin.z < end) slowest = Math.min(slowest, moved);
        return last.z - origin.z > end;
      },
    });
    if (last.z - origin.z < end) wrong.push(`${label}: truck stopped at z ${(last.z - origin.z).toFixed(1)}`);
    else if (slowest <= WOOD_MOMENTUM_THRESHOLD) wrong.push(`${label}: slowed to ${slowest.toFixed(2)} blocks/tick, too slow to demolish`);
    if (road) {
      const replaced = new Set(rows.filter(row => row.y === 0).map(row => row.z));
      let kept = 0;
      let lost = 0;
      for (let z = -5; z <= end; z++) for (const x of across) if (!replaced.has(z)) typeAt(x, z, 0) === road ? kept++ : lost++;
      if (lost) wrong.push(`${label}: ${lost} of ${kept + lost} surface blocks destroyed`);
    }
    for (const { z, y, block, tall = 1 } of rows) {
      for (let h = y; h < y + tall; h++) {
        if (typeAt(0, z, h) !== "air") wrong.push(`${label}: ${block} at z ${z}, layer ${h} still stands in the truck's path (${typeAt(0, z, h)})`);
      }
    }
    checks.push(`${label}: driven at ${slowest.toFixed(2)} blocks/tick or more, ${road ? "surface intact" : "ground intact"}` +
      `${rows.length ? `, broke ${rows.map(row => `${row.block} in layer ${row.y}`).join(", ")}` : ""}`);
    truck.remove();
  }

  // Up a flight of wooden stairs at speed: recorded, not judged.
  park(driver, origin);
  resetArena(dimension, origin);
  for (let i = 0; i < 8; i++) {
    if (i) fill(dimension, at(origin, -3, 20 + i), at(origin, 3, 20 + i, GROUND_Y + i - 1), "stone");
    fill(dimension, at(origin, -3, 20 + i, GROUND_Y + i), at(origin, 3, 20 + i, GROUND_Y + i), 'oak_stairs ["weirdo_direction"=2]');
  }
  fill(dimension, at(origin, -3, 28), at(origin, 3, 60, GROUND_Y + 7), "stone");
  const climber = spawnTruck(dimension, run, at(origin, 0, -3));
  await wait(10);
  await board(driver, climber, 0);
  await drive(driver, 100, { onTick: () => climber.location.z - origin.z > 36 });
  const stairsLeft = [0, 1, 2, 3, 4, 5, 6, 7].map(i => across.filter(x => typeAt(x, 20 + i, i) === "oak_stairs").length);
  checks.push(`up 8 oak stairs at speed: reached z ${(climber.location.z - origin.z).toFixed(1)}, ` +
    `${(climber.location.y - GROUND_Y).toFixed(2)} up; stairs left per step, of 5: ${stairsLeft.join(" ")}`);
  climber.remove();
  if (wrong.length) throw new Error(`${wrong.join("; ")} | ${checks.join(" | ")}`);
  return checks;
}

async function foliage_shearing({ dimension, origin, driver, run }) {
  const truck = spawnTruck(dimension, run, at(origin, 0, 3));
  await wait(10);
  await board(driver, truck, 0);
  fill(dimension, at(origin, -1, 4, GROUND_Y + 1), at(origin, 1, 5, GROUND_Y + 3), 'oak_leaves ["persistent_bit"=true]');
  await wait(20);
  const remaining = [];
  for (let x = -1; x <= 1; x++) for (let y = 1; y <= 3; y++) for (let z = 4; z <= 5; z++) {
    if (dimension.getBlock(at(origin, x, z, GROUND_Y + y)).typeId.includes("leaves")) remaining.push(`${x},${y},${z}`);
  }
  if (remaining.length) throw new Error("Foliage Shearing left leaves at rest: " + remaining.join(" "));

  // In the same spot a flower pot and a sapling stay (#54), beside leaves that are cleared.
  const spared = [[-1, "flower_pot"], [1, "oak_sapling"]];
  for (const [x, block] of spared) fill(dimension, at(origin, x, 5), at(origin, x, 5), block);
  fill(dimension, at(origin, 0, 5), at(origin, 0, 5), 'oak_leaves ["persistent_bit"=true]');
  await wait(20);
  const leaves = dimension.getBlock(at(origin, 0, 5)).typeId;
  if (leaves !== "minecraft:air") throw new Error("Foliage Shearing left leaves at ground height: " + leaves);
  for (const [x, block] of spared) {
    const now = dimension.getBlock(at(origin, x, 5)).typeId;
    if (now !== `minecraft:${block}`) throw new Error(`Foliage Shearing removed the ${block} ahead of a parked truck: ${now}`);
  }
  return [
    "parked truck with a driver shears an overhanging canopy",
    "a flower pot and a sapling ahead of it stay, while leaves between them are cleared",
  ];
}

async function dye_repaint({ dimension, origin, driver, run }) {
  const truck = spawnTruck(dimension, run, at(origin, 0, 3));
  await wait(10);
  if (truck.getProperty("blake:color") !== 0) throw new Error("Bare spawn must start red");
  driver.teleport(at(origin, -2, 3));
  // Every dye, red last so each repaint changes the color it finds.
  for (const name of [...PALETTE.slice(1), PALETTE[0]]) {
    driver.setItem(new ItemStack(`minecraft:${name}_dye`, 3), 0, true);
    driver.isSneaking = true;
    await wait(4);
    driver.interactWithEntity(truck);
    await wait(6);
    driver.isSneaking = false;
    const color = truck.getProperty("blake:color");
    const left = driver.getComponent("minecraft:inventory").container.getItem(0)?.amount;
    if (color !== PALETTE.indexOf(name)) throw new Error(`Sneak-Dye Repainting with ${name} dye gave color ${color}`);
    if (left !== 3) throw new Error(`Sneak-Dye Repainting consumed ${name} dye: ${left} left`);
    if (riders(truck).length) throw new Error(`Sneak-interact with ${name} dye mounted the truck`);
  }
  return ["sneak-interact with each of the 16 dyes repaints the truck to that dye's color",
    "no dye consumed and nobody mounted"];
}

// Spawn sources: a bare summon is red, each blake:spawn_<color> event gives exactly its color,
// the crafted Vehicle Item deploys red, and the Creative spawn egg randomizes across all 16.
async function spawn_sources({ dimension, origin, driver, run }) {
  const checks = [];
  const spot = at(origin, 0, 6);
  const trucksNear = () => dimension.getEntities({ type: run.entity_id, location: spot, maxDistance: 8 });
  const spawnedColor = async (spawn, label) => {
    trucksNear().forEach(truck => truck.remove());
    await spawn();
    await wait(2);
    const found = trucksNear();
    if (found.length !== 1) throw new Error(`${label} spawned ${found.length} trucks`);
    const color = found[0].getProperty("blake:color");
    found[0].remove();
    return color;
  };
  const summon = event => async () => dimension.runCommand(
    `summon ${run.entity_id} ${spot.x} ${spot.y} ${spot.z} 0 0${event ? " " + event : ""}`);

  const bare = await spawnedColor(summon(), "bare summon");
  if (bare !== 0) throw new Error("Bare summon is not red: color " + bare);
  checks.push("bare summon spawns red");
  for (const [index, name] of PALETTE.entries()) {
    const color = await spawnedColor(summon(`blake:spawn_${name}`), `blake:spawn_${name}`);
    if (color !== index) throw new Error(`blake:spawn_${name} spawned color ${color}, expected ${index}`);
  }
  checks.push("each of the 16 blake:spawn_<color> events spawns exactly its color");

  // Items are placed through the Simulated Driver's real item use on the ground block.
  const ground = { x: Math.floor(spot.x), y: GROUND_Y - 1, z: Math.floor(spot.z) };
  driver.teleport(at(origin, -3, 6));
  await wait(4);
  // A Simulated Driver's item uses are rate-limited (a use rejected right after the last one
  // registered within 8 ticks of retrying in Scenario Runs), so click until it registers.
  let maxUseWait = 0;
  const place = itemId => async () => {
    for (let tick = 0; tick < 40; tick++) {
      if (driver.useItemOnBlock(new ItemStack(itemId), ground, Direction.Up)) {
        maxUseWait = Math.max(maxUseWait, tick);
        return;
      }
      await wait(1);
    }
    throw new Error(`${itemId} use never registered in 40 ticks`);
  };
  const crafted = [];
  for (let i = 0; i < 8; i++) crafted.push(await spawnedColor(place("blake:monster_truck_vehicle"), "Vehicle Item"));
  if (crafted.some(color => color !== 0)) throw new Error("Vehicle Item did not deploy red: " + crafted.join(","));
  checks.push("Survival: 8 placements of the crafted Vehicle Item all deploy red");

  // 200 placements: the chance a uniform 16-way pick misses any color is about 4e-5.
  const counts = new Array(PALETTE.length).fill(0);
  driver.setGameMode(GameMode.Creative);
  try {
    for (let i = 0; i < 200; i++) {
      const color = await spawnedColor(place("blake:monster_truck_spawn_egg"), "spawn egg");
      if (!(color >= 0 && color < PALETTE.length)) throw new Error("Spawn egg gave invalid color " + color);
      counts[color]++;
    }
  } finally {
    driver.setGameMode(GameMode.Survival);
  }
  const missing = PALETTE.filter((_, index) => counts[index] === 0);
  if (missing.length) throw new Error(`Spawn egg never produced ${missing.join(", ")} in 200 placements: ${counts.join(",")}`);
  checks.push(`Creative: 200 spawn egg placements produced all 16 colors (counts ${counts.join(",")}); item use waited up to ${maxUseWait} ticks`);
  return checks;
}

// The retrieval bench: a truck spawned, destroyed by kill(truck), and the items it dropped counted.
function retrievalBench({ dimension, origin, run }) {
  const location = at(origin, 0, 6);
  const clear = () => dimension.getEntities({ type: "minecraft:item", location, maxDistance: 6 }).forEach(item => item.remove());
  // A killed entity can stay valid through its death animation, its gauge at 0.
  const dead = truck => !truck.isValid || truck.getComponent("minecraft:health").currentValue <= 0;
  // Items are counted as they spawn, so drops that land in fire (lightning ignites the ground)
  // still count. kill(truck) destroys the truck and resolves once it is gone.
  const destroy = async kill => {
    clear();
    const totals = new Map();
    const spawned = world.afterEvents.entitySpawn.subscribe(({ entity }) => {
      if (entity.typeId !== "minecraft:item" || horizontal(entity.location, location) > 6) return;
      const stack = entity.getComponent("minecraft:item")?.itemStack;
      if (stack) totals.set(stack.typeId, (totals.get(stack.typeId) || 0) + stack.amount);
    });
    try {
      const truck = spawnTruck(dimension, run, location);
      await wait(5);
      await kill(truck);
      if (!dead(truck)) throw new Error("truck survived: Durability " + health(truck));
      await wait(10);
    } finally {
      world.afterEvents.entitySpawn.unsubscribe(spawned);
    }
    clear();
    return totals;
  };
  const oneVehicleItem = (drops, label) => {
    if (drops.get("blake:monster_truck_vehicle") !== 1 || drops.has("minecraft:iron_ingot")) {
      throw new Error(`${label} must return exactly one Vehicle Item: ${JSON.stringify([...drops])}`);
    }
  };
  return { dead, destroy, oneVehicleItem };
}

// retrieval_full_health stops swinging after this many ticks: 2666 measured from full health (run 11fa266d), plus 20%.
const FULL_HEALTH_SWING_TICKS = 3200;

async function retrieval({ dimension, origin, driver, run }) {
  const { dead, destroy, oneVehicleItem } = retrievalBench({ dimension, origin, run });
  const applied = cause => async truck => {
    truck.applyDamage(5000, { cause });
    await wait(2);
  };
  const scrapOnly = (drops, label) => {
    if ((drops.get("minecraft:iron_ingot") || 0) < 1 || drops.has("blake:monster_truck_vehicle")) {
      throw new Error(`${label} must drop Scrap only: ${JSON.stringify([...drops])}`);
    }
  };

  // A real swing from a Survival player, with the truck worn down first: the blow that would
  // kill it returns the Vehicle Item. retrieval_full_health swings from full health (opt-in: 2 minutes).
  let swings = 0;
  const retrieved = await destroy(async truck => {
    truck.setDynamicProperty(DURABILITY_PROPERTY, 1);
    for (let tick = 0; tick < 100 && !dead(truck); tick++) {
      if (driver.attackEntity(truck)) swings++;
      await wait(1);
    }
  });
  oneVehicleItem(retrieved, "Player-fatal retrieval");
  const checks = [`a player's punches (${swings} swings at a worn-down truck) return exactly one Vehicle Item and no Scrap`];

  for (const cause of [EntityDamageCause.entityExplosion, EntityDamageCause.lava, EntityDamageCause.fire]) {
    scrapOnly(await destroy(applied(cause)), `${cause} destruction`);
  }
  checks.push("explosion, lava, and fire destruction drop Scrap only");

  // Mob combat: a zombie's fatal blow.
  const zombie = dimension.spawnEntity("minecraft:zombie", at(origin, 6, 6));
  try {
    scrapOnly(await destroy(async truck => {
      truck.applyDamage(5000, { cause: EntityDamageCause.entityAttack, damagingEntity: zombie });
      await wait(2);
    }), "a zombie's fatal blow");
  } finally {
    if (zombie.isValid) zombie.remove();
  }
  checks.push("a zombie's fatal blow drops Scrap only");

  // Lightning: a real bolt on a worn-down truck; the killing blow must be the lightning itself.
  let killedBy;
  const died = world.afterEvents.entityDie.subscribe(event => {
    if (event.deadEntity.typeId === run.entity_id) killedBy = event.damageSource.cause;
  });
  try {
    scrapOnly(await destroy(async truck => {
      truck.setDynamicProperty(DURABILITY_PROPERTY, 1);
      dimension.spawnEntity("minecraft:lightning_bolt", truck.location);
      for (let tick = 0; tick < 40 && !dead(truck); tick++) await wait(1);
    }), "a lightning kill");
  } finally {
    world.afterEvents.entityDie.unsubscribe(died);
  }
  if (killedBy !== EntityDamageCause.lightning) throw new Error("Lightning test truck was killed by " + killedBy);
  checks.push("a lightning strike's fatal blow drops Scrap only");
  return checks;
}

async function retrieval_full_health({ dimension, origin, driver, run }) {
  const { dead, destroy, oneVehicleItem } = retrievalBench({ dimension, origin, run });
  // Real swings from a Survival player take a fresh truck from full health to the fatal blow,
  // which returns the Vehicle Item. Measured (run 2849f48e): one hit lands every 10 ticks (the
  // damage immunity window; attackEntity returns false in between). A fist deals 1 (about 500 s
  // from full); after the 0.25 combat multiplier (durability.js) a netherite sword deals 2.25 and a
  // Sharpness V netherite sword 3.75: 266 swings, 2666 ticks (about 133 s, run 11fa266d). The
  // Sharpness V sword keeps the Scenario Run bounded. Over that long, slimes and other hostile
  // mobs spawned, knocked the driver about (some swings landed as 5.625 critical hits) and killed
  // them, dropping the sword (runs 12e6c450, f74d9c78), so the swings run on Peaceful.
  const inventory = driver.getComponent("minecraft:inventory").container;
  const sword = new ItemStack("minecraft:netherite_sword", 1);
  sword.getComponent("minecraft:enchantable").addEnchantment({ type: new EnchantmentType("sharpness"), level: 5 });
  inventory.setItem(driver.selectedSlotIndex, sword);
  let swings = 0;
  let startHealth;
  const startTick = system.currentTick;
  let retrieved;
  const difficulty = world.getDifficulty();
  world.setDifficulty(Difficulty.Peaceful);
  try {
    retrieved = await destroy(async truck => {
      startHealth = health(truck);
      for (let tick = 0; tick < FULL_HEALTH_SWING_TICKS && !dead(truck); tick++) {
        if (driver.attackEntity(truck)) swings++;
        await wait(1);
      }
    });
  } finally {
    inventory.setItem(driver.selectedSlotIndex, undefined);
    world.setDifficulty(difficulty);
  }
  if (startHealth !== TRUCK_MAX_HEALTH) throw new Error(`Retrieval truck started at ${startHealth} Durability, not full`);
  // No entityDie fires: main.js cancels a player's fatal blow and removes the truck itself, and only that
  // path drops a Vehicle Item, so the drop below also shows the fatal blow was the driver's.
  oneVehicleItem(retrieved, "Player-fatal retrieval from full health");
  return [`a player's swings (Sharpness V netherite sword, ${swings} swings over ` +
    `${system.currentTick - startTick} ticks from ${startHealth} Durability) ` +
    "return exactly one Vehicle Item and no Scrap"];
}

// Two players share the truck and swap seats: both leave by Sneak, the passenger takes the Driver
// Seat and the first driver the Passenger Seat. Only whoever holds seat 0 drives.
async function seat_swap({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const truck = spawnTruck(dimension, run, at(origin, 0, 2));
  await wait(10);
  await board(driver, truck, 0);
  const second = spawnPlayer("SimulatedPassenger");
  await wait(10);
  await board(second, truck, 1);
  checks.push(`${driver.name} took the Driver Seat and ${second.name} the Passenger Seat`);

  const exits = [];
  for (const player of [driver, second]) exits.push(await sneakOut(truck, player));
  for (const player of [driver, second]) player.isSneaking = false;
  await wait(5);
  if (riders(truck).length) throw new Error("Truck still had riders after both left: " + riders(truck).map(r => r?.name).join(","));
  checks.push("both left by Sneak: " + exits.join("; "));

  await board(second, truck, 0);
  await board(driver, truck, 1);
  for (const [player, seat] of [[second, 0], [driver, 1]]) {
    if (player.getComponent("minecraft:riding")?.entityRidingOn?.id !== truck.id) throw new Error(`${player.name} in seat ${seat} is not riding the truck`);
  }
  checks.push(`swapped: ${second.name} in the Driver Seat, ${driver.name} in the Passenger Seat, both riding the truck`);

  // The new passenger's full forward input must not drive; the new driver's must.
  const parked = truck.location;
  await holdMovement(driver, { x: 0, y: 1 }, 30);
  const passengerMoved = horizontal(truck.location, parked);
  if (passengerMoved > 0.5) throw new Error(`New passenger's input moved the truck ${passengerMoved.toFixed(2)} blocks`);
  const before = truck.location;
  await drive(second, 20);
  const driverMoved = horizontal(truck.location, before);
  if (driverMoved < 5) throw new Error(`New driver's input moved the truck only ${driverMoved.toFixed(2)} blocks`);
  checks.push(`after the swap the passenger's input moved the truck ${passengerMoved.toFixed(2)} blocks and ` +
    `the new driver's ${driverMoved.toFixed(1)} blocks in 20 ticks`);
  return checks;
}

// Sneak on flat ground sets a rider down outside the door of the seat they left, with the other seat
// still taken: the driver out of the left door, the passenger out of the right (+X and -X facing +Z),
// 1.5 to 2.2 blocks from the truck's middle, standing on a solid block with two blocks of air above.
// Each rider boards from the side opposite their door, so the engine leaving them where they boarded
// cannot pass. sneakOut fakes the Sneak (isSneaking, then ejectRider); sneak_dismounts is the client side.
// The door is fixed to the truck's facing: a driver who leaves while the truck still rolls backward is set
// down out of the driver's door, not the passenger's. A rider teleported away from the seat (player.teleport
// and /tp both dismount, run bd5d8c33) is left where they went, not pulled back beside the truck.
async function door_dismount({ dimension, origin, driver, run, spawnPlayer }) {
  const checks = [];
  const passenger = spawnPlayer("SimulatedPassenger");
  await wait(10);
  const freshTruck = async () => {
    park(driver, origin);
    park(passenger, origin);
    resetArena(dimension, origin);
    const truck = spawnTruck(dimension, run, at(origin, 0, 4));
    await wait(10);
    const t = truck.location;
    await board(driver, truck, 0, { x: t.x - 2, y: t.y, z: t.z });
    await board(passenger, truck, 1, { x: t.x + 2, y: t.y, z: t.z });
    return truck;
  };
  for (const [leaving, seat, door] of [[driver, 0, 1], [passenger, 1, -1]]) {
    const truck = await freshTruck();
    const exit = await sneakOut(truck, leaving);
    leaving.isSneaking = false;
    await wait(5);
    const stayed = riders(truck).map(rider => rider?.id);
    const other = seat === 0 ? passenger : driver;
    if (!stayed.includes(other.id)) throw new Error(`seat ${seat} exit: ${other.name} left the truck too`);
    const truckAt = truck.location;
    const p = leaving.location;
    const head = headingVector(yawOf(truck));
    // The door side of seat 0 is the truck's left: (head.z, -head.x).
    const side = ((p.x - truckAt.x) * head.z - (p.z - truckAt.z) * head.x) * door;
    const ahead = (p.x - truckAt.x) * head.x + (p.z - truckAt.z) * head.z;
    const where = `at (${(p.x - truckAt.x).toFixed(2)}, ${(p.y - truckAt.y).toFixed(2)}, ${(p.z - truckAt.z).toFixed(2)}) from the truck`;
    if (!(side >= 1.5 - 0.1 && side <= 2.2 + 0.1)) {
      throw new Error(`seat ${seat} exit: ${leaving.name} ${where}, ${side.toFixed(2)} blocks out of its door (1.5 to 2.2)`);
    }
    if (Math.abs(ahead) > 1) throw new Error(`seat ${seat} exit: ${leaving.name} ${where}, not beside the cab`);
    const feet = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) };
    const below = dimension.getBlock({ ...feet, y: feet.y - 1 });
    const air = [0, 1].map(dy => dimension.getBlock({ ...feet, y: feet.y + dy })?.isAir);
    if (!below || below.isAir || below.isLiquid || !air[0] || !air[1]) {
      throw new Error(`seat ${seat} exit: ${leaving.name} ${where} stands on ${below?.typeId} with air above ${JSON.stringify(air)}`);
    }
    checks.push(`seat ${seat}: ${exit}; set down ${side.toFixed(2)} blocks out of the ${door > 0 ? "left (driver's)" : "right (passenger's)"} ` +
      `door, ${ahead.toFixed(2)} ahead of the middle, on ${below.typeId} with two air above; ${other.name} still seated`);
    truck.remove();
  }

  // Reversing exit: 30 ticks of S, then the Sneak while the truck still rolls backward.
  {
    const truck = await freshTruck();
    const parked = { ...truck.location };
    await drive(driver, 30, { forward: -1 });
    driver.isSneaking = true;
    truck.getComponent("minecraft:rideable").ejectRider(driver);
    let truckAtExit;
    let stepAtExit = 0;
    let prev = { ...truck.location };
    for (let tick = 0; tick < 5 && !truckAtExit; tick++) {
      await wait(1);
      if (!riders(truck).some(rider => rider?.id === driver.id)) {
        truckAtExit = { ...truck.location };
        stepAtExit = horizontal(truck.location, prev);
      }
      prev = { ...truck.location };
    }
    driver.isSneaking = false;
    if (!truckAtExit) throw new Error("reversing exit: the driver did not leave the truck");
    const reversed = parked.z - truckAtExit.z;
    if (reversed < 3 || stepAtExit < 0.1) {
      throw new Error(`reversing exit: the truck had reversed ${reversed.toFixed(2)} blocks and moved ${stepAtExit.toFixed(2)} on the exit tick; it must still be rolling backward`);
    }
    await wait(5);
    if (riders(truck)[0]?.id !== passenger.id) throw new Error("reversing exit: the passenger did not keep their seat");
    const head = headingVector(yawOf(truck));
    if (Math.abs(head.z - 1) > 0.05) throw new Error(`reversing exit: the truck turned while reversing straight (yaw ${yawOf(truck).toFixed(1)})`);
    const p = driver.location;
    const side = (p.x - truckAtExit.x) * head.z - (p.z - truckAtExit.z) * head.x;
    const ahead = (p.x - truckAtExit.x) * head.x + (p.z - truckAtExit.z) * head.z;
    const where = `at (${(p.x - truckAtExit.x).toFixed(2)}, ${(p.y - truckAtExit.y).toFixed(2)}, ${(p.z - truckAtExit.z).toFixed(2)}) from where the truck was at the exit`;
    if (!(side >= 1.5 - 0.1 && side <= 2.2 + 0.1)) {
      throw new Error(`reversing exit: ${driver.name} ${where}, ${side.toFixed(2)} blocks out of the driver's door (1.5 to 2.2): ` +
        `set down ${side < 0 ? "out of the passenger's door" : "off the door line"} while the truck rolled backward`);
    }
    // The truck moves up to 0.4 blocks between the exit tick and the add-on's teleport.
    if (Math.abs(ahead) > 1.5) throw new Error(`reversing exit: ${driver.name} ${where}, not beside the cab`);
    checks.push(`reversing exit: the truck had reversed ${reversed.toFixed(2)} blocks and was still moving ${stepAtExit.toFixed(2)} blocks/tick when the driver left; ` +
      `set down ${side.toFixed(2)} blocks out of the left (driver's) door, ${ahead.toFixed(2)} ahead of the middle; ${passenger.name} still seated`);
    truck.remove();
  }

  // A seated driver teleported 30 blocks away is left there, not pulled back beside the truck.
  {
    const truck = await freshTruck();
    const far = at(origin, 0, 34);
    driver.teleport(far);
    await wait(5);
    if (riders(truck).some(rider => rider?.id === driver.id)) throw new Error("teleported driver is still listed as a rider");
    const fromTruck = horizontal(driver.location, truck.location);
    const fromFar = horizontal(driver.location, far);
    if (fromFar > 1) {
      throw new Error(`driver teleported ${horizontal(far, truck.location).toFixed(0)} blocks away was moved: now ${fromTruck.toFixed(2)} blocks from the truck, ${fromFar.toFixed(2)} from where they went`);
    }
    if (riders(truck)[0]?.id !== passenger.id) throw new Error("teleport exit: the passenger did not keep their seat");
    checks.push(`a driver teleported ${fromTruck.toFixed(0)} blocks away left the seat and stayed ${fromFar.toFixed(2)} blocks from where they went; ${passenger.name} still seated`);
    truck.remove();
  }
  return checks;
}

async function incline_pitch({ dimension, origin, driver, run }) {
  const checks = [];
  for (const [rise, run_] of [[1, 2], [1, 3], [1, 1]]) {
    park(driver, origin);
    resetArena(dimension, origin);
    // At least 20 blocks of run per flight, so pitch settles past its smoothing ramp.
    const steps = Math.max(10, Math.ceil(20 / run_));
    const start = 4;
    const upEnd = start + steps * run_;
    const plateauEnd = upEnd + 6;
    for (let i = 1; i <= steps; i++) {
      // Up stairs, a 6-block plateau, then mirrored down stairs.
      fill(dimension, at(origin, -3, start + (i - 1) * run_), at(origin, 3, start + i * run_ - 1, GROUND_Y + i * rise - 1), "stone");
      fill(dimension, at(origin, -3, plateauEnd + (steps - i) * run_), at(origin, 3, plateauEnd + (steps - i + 1) * run_ - 1, GROUND_Y + i * rise - 1), "stone");
    }
    fill(dimension, at(origin, -3, upEnd), at(origin, 3, plateauEnd - 1, GROUND_Y + steps * rise - 1), "stone");
    const downEnd = plateauEnd + steps * run_;
    const truck = spawnTruck(dimension, run, at(origin, 0, 1));
    await wait(10);
    await board(driver, truck, 0);
    const up = [];
    const down = [];
    let previous = truck.getProperty("blake:pitch_angle");
    let maxStep = 0;
    await drive(driver, 260, {
      forward: 0.5,
      onTick: () => {
        const pitch = truck.getProperty("blake:pitch_angle");
        maxStep = Math.max(maxStep, Math.abs(pitch - previous));
        previous = pitch;
        const z = truck.location.z - origin.z;
        // Settled pitch: the second half of each flight of stairs, away from its ends.
        if (z > start + steps * run_ / 2 && z < upEnd - run_) up.push(pitch);
        if (z > plateauEnd + steps * run_ / 2 && z < downEnd - run_) down.push(pitch);
        return z > downEnd + 3;
      },
    });
    await wait(40);
    const settled = truck.getProperty("blake:pitch_angle");
    const { low, high } = pitchBand(rise, run_);
    const mean = values => values.reduce((a, b) => a + b, 0) / Math.max(values.length, 1);
    const label = `${rise}:${run_} (expected ${low.toFixed(1)}° to ${high.toFixed(1)}°)`;
    if (!up.length || !down.length || truck.location.z - origin.z < downEnd + 1) {
      throw new Error(`${label}: truck did not traverse the ramp to flat ground (z=${(truck.location.z - origin.z).toFixed(1)})`);
    }
    if (mean(up) < low || mean(up) > high) throw new Error(`${label}: uphill mean pitch ${mean(up).toFixed(1)}° ${JSON.stringify(up)}`);
    if (-mean(down) < low || -mean(down) > high) throw new Error(`${label}: downhill mean pitch ${mean(down).toFixed(1)}° ${JSON.stringify(down)}`);
    if (settled !== 0) throw new Error(`${label}: pitch did not return to level on flat ground: ${settled}`);
    if (maxStep > PITCH_MAX_STEP) throw new Error(`${label}: pitch jumped ${maxStep}° in one tick`);
    checks.push(`${label}: uphill ${mean(up).toFixed(1)}°, downhill ${mean(down).toFixed(1)}°, level ${settled}°, max step ${maxStep}°/tick`);
    truck.remove();
    park(driver, origin);
    await wait(5);
  }
  return checks;
}

// On flat ground the truck sits level whatever its wheels touch (#53). What the truck passes through does not tilt
// it; a thin or half block under one axle tilts it no more than its real height does.
const atMost = (height) => Math.round(degrees(Math.atan(height / PITCH_AXLE_SPAN)));
const LOW_BLOCKS = [
  { block: "short_grass", limit: 0 },
  { block: "poppy", limit: 0 },
  { block: "torch", limit: 0 },
  { block: "rail", limit: 0 },
  { block: "white_carpet", limit: atMost(1 / 16) },
  { block: "snow_layer", limit: atMost(1 / 8) },
  { block: 'snow_layer ["height"=4]', limit: atMost(4 / 8), least: 1 },
  { block: "tuff_slab", limit: atMost(1 / 2), least: 1 },
];

async function level_on_flat({ dimension, origin, driver, run }) {
  const checks = [];
  const wrong = [];
  const judge = (label, { block, limit, least = 0 }, pitch) => {
    if (Math.abs(pitch) > limit || Math.abs(pitch) < least) wrong.push(`${block} ${label}: ${pitch} degrees (${least} to ${limit})`);
  };
  // Parked with a row of each block under the front axle alone: every truck without a driver at once, then one
  // at a time with a driver.
  const spot = i => at(origin, 0, 2 + i * 6);
  for (const [i, { block }] of LOW_BLOCKS.entries()) fill(dimension, at(origin, -3, 3 + i * 6), at(origin, 3, 3 + i * 6), block);
  const trucks = LOW_BLOCKS.map((_, i) => spawnTruck(dimension, run, spot(i)));
  await wait(40);
  const parked = [];
  for (const [i, low] of LOW_BLOCKS.entries()) {
    parked.push(trucks[i].getProperty("blake:pitch_angle"));
    judge("under the front axle, no driver", low, parked[i]);
  }
  const driven = [];
  for (const [i, low] of LOW_BLOCKS.entries()) {
    await board(driver, trucks[i], 0);
    await wait(12);
    driven.push(trucks[i].getProperty("blake:pitch_angle"));
    judge("under the front axle, with a driver", low, driven[i]);
    if (dimension.getBlock(at(origin, 0, 3 + i * 6)).isAir) wrong.push(`${low.block} was cleared, so it was not under the axle`);
    trucks[i].remove();
    await wait(2);
  }
  checks.push(`parked with one axle on it, without / with a driver: ${LOW_BLOCKS.map((low, i) => `${low.block} ${parked[i]} / ${driven[i]}`).join(", ")} degrees`);

  // Drive across a level field with rows of them, slowly and at full throttle, then through a passage
  // 2 blocks high. The truck body is 1.95 tall, so the ceiling is just above it.
  const cross = async (label, forward, limit, build, meets) => {
    park(driver, origin);
    resetArena(dimension, origin);
    build();
    const truck = spawnTruck(dimension, run, at(origin, 0, -3));
    await wait(10);
    await board(driver, truck, 0);
    const seen = [];
    let met = 0;
    await drive(driver, 160, {
      forward,
      onTick: () => {
        if (meets(truck.location)) met++;
        const pitch = truck.getProperty("blake:pitch_angle");
        if (pitch) seen.push(`${pitch} at z ${(truck.location.z - origin.z).toFixed(1)}`);
        if (Math.abs(pitch) > limit) wrong.push(`${label}: ${seen.at(-1)}`);
        return truck.location.z - origin.z > 44;
      },
    });
    if (truck.location.z - origin.z < 40) throw new Error(`${label}: truck stopped at z ${(truck.location.z - origin.z).toFixed(1)}`);
    if (met < 5) throw new Error(`${label}: the truck met what it was to cross on only ${met} ticks, so staying level proves nothing`);
    truck.remove();
    checks.push(`${label}: pitch never over ${limit} degrees, on or under it for ${met} ticks`);
  };
  const rows = (blocks) => () => {
    for (let z = 5; z < 40; z++) if (z % 3 === 0) fill(dimension, at(origin, -3, z), at(origin, 3, z), blocks[z / 3 % blocks.length]);
  };
  // The block at an axle, and the block just above the truck's roof.
  const onRow = ({ x, y, z }) => [-1, 1].some(end => !dimension.getBlock({ x, y, z: z + end * PITCH_AXLE_SPAN / 2 }).isAir);
  const underCeiling = ({ x, y, z }) => dimension.getBlock({ x, y: y + 2, z }).typeId === "minecraft:stone";
  const passage = () => fill(dimension, at(origin, -4, 12, GROUND_Y + 2), at(origin, 4, 30, GROUND_Y + 2), "stone");
  for (const [pace, forward] of [["a third of", 0.33], ["full", 1]]) {
    await cross(`meadow at ${pace} throttle`, forward, 0, rows(["short_grass", "poppy", "torch", "rail"]), onRow);
    await cross(`carpets at ${pace} throttle`, forward, atMost(1 / 16), rows(["white_carpet"]), onRow);
    await cross(`passage 2 blocks high at ${pace} throttle`, forward, 0, passage, underCeiling);
  }
  if (wrong.length) throw new Error(`${wrong.length} readings tilted: ${wrong.slice(0, 25).join("; ")}`);
  return checks;
}

// /kill destroys a truck, from the server and from a player's command, as the Client Input Run's fresh_truck needs.
async function kill_command({ dimension, origin, driver, run }) {
  const seen = [];
  const hurt = world.beforeEvents.entityHurt.subscribe(event => {
    if (event.hurtEntity.typeId !== run.entity_id) return;
    seen.push(`${event.damageSource.cause} ${event.damage} by ${event.damageSource.damagingEntity?.typeId}`);
  });
  const checks = [];
  try {
    for (const [label, source] of [["server", dimension], ["player", driver]]) {
      const truck = spawnTruck(dimension, run, at(origin, 0, 6));
      await wait(5);
      seen.length = 0;
      source.runCommand(`kill @e[type=${run.entity_id}]`);
      await wait(5);
      if (truck.isValid && truck.getComponent("minecraft:health").currentValue > 0) {
        throw new Error(`a ${label}'s /kill left the truck alive; hurt events: ${JSON.stringify(seen)}`);
      }
      checks.push(`a ${label}'s /kill destroyed the truck (${seen.join("; ")})`);
    }
  } finally {
    world.beforeEvents.entityHurt.unsubscribe(hurt);
  }
  return checks;
}

export const SCENARIOS = {
  smoke, seats, auto_step, steering, handbrake, wheel_roll, crush_stomp, downhill_no_stomp, shock_absorption,
  flotation_water, flotation_lava, trample, spares_projectiles, heavy_collision, demolition, road_surface, foliage_shearing,
  dye_repaint, retrieval, retrieval_full_health, incline_pitch, level_on_flat, spawn_sources, two_seat_drop, exits_after_landing,
  liquid_start_water, liquid_start_lava, shoreline_wall, shoreline_step, shoreline_uneven_water, shoreline_uneven_lava, seat_swap, door_dismount, reseat_keeps_seats, lava_stay_keeps_seats,
  liquid_drop_water, liquid_drop_lava, underwater_plants, kill_command,
};

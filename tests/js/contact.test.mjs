// Behaviour tests for contact.js: what the truck's tires and bumper do to the entities they
// touch (Tire Trample, Molten Tire Trample, heavy collisions, the hit cooldown), driven through
// stepContact with a fake world. Spec outcomes (CONTEXT.md, ADR-0008, ADR-0009) are hard-coded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MinecraftEntityTypes } from "@minecraft/vanilla-data";

import { HEAVY_RAM_MIN_DAMAGE, HEAVY_RAM_SPEED, isProtectedTarget, stepContact } from "../../behavior_packs/MonsterTruck_BP/scripts/contact.js";
import { createFakeDimension, createFakeEntity, createFakeTruck } from "./fake_world.mjs";

const AT = { x: 0.5, y: 61, z: 0.5 };
const AHEAD = { x: 0.5, y: 61, z: 3 }; // in front of a truck heading +Z

function scene(targetType = "minecraft:zombie") {
  const dimension = createFakeDimension();
  const truck = createFakeTruck({ location: AT });
  const target = createFakeEntity({ typeId: targetType, location: AHEAD });
  dimension.entities.push(truck, target);
  const hitCooldowns = new Map();
  const contact = (speed, { tick = 1000, moltenUntil } = {}) =>
    stepContact(truck, dimension, { location: AT, heading: { x: 0, z: 1 }, speed, moltenUntil, hitCooldowns, holds: new Map(), tick });
  return { truck, target, hitCooldowns, contact };
}

const PROJECTILES = [
  "arrow", "breeze_wind_charge_projectile", "dragon_fireball", "egg", "ender_pearl", "eye_of_ender_signal", "fireball",
  "fireworks_rocket", "fishing_hook", "lingering_potion", "llama_spit", "shulker_bullet", "small_fireball", "snowball",
  "splash_potion", "thrown_trident", "wind_charge_projectile", "wither_skull", "wither_skull_dangerous", "xp_bottle",
];
const VEHICLES = ["boat", "chest_boat", "minecart", "chest_minecart", "command_block_minecart", "hopper_minecart", "tnt_minecart"];

// Tame mobs are told apart by their components, not their type. Dropped items are not in the vanilla type list.
test("of all the entity types in the game the truck spares projectiles, items, orbs, vehicles and players only", () => {
  const types = [...Object.values(MinecraftEntityTypes), "minecraft:item"];
  const spared = types.filter((typeId) => isProtectedTarget({ id: "target", typeId })).map((id) => id.replace("minecraft:", ""));
  assert.deepEqual(spared.sort(), [...PROJECTILES, ...VEHICLES, "item", "xp_orb", "player"].sort());
});

test("a molten truck at speed does not push, hurt or burn projectiles, items and orbs, but does a mob", () => {
  for (const name of [...PROJECTILES, "item", "xp_orb"]) {
    const { target, contact } = scene("minecraft:" + name);
    contact(1.1, { moltenUntil: 2000 });
    assert.deepEqual([target.impulses.length, target.damage.length, target.fire.length], [0, 0, 0], name);
  }
  const { target, contact } = scene("minecraft:zombie");
  contact(1.1, { moltenUntil: 2000 });
  assert.deepEqual([target.impulses.length, target.damage.length, target.fire.length], [1, 1, 1], "zombie");
});

test("a hit the engine rejects with damage options still lands as a plain hit", () => {
  const { target, contact } = scene();
  target.applyDamage = (amount, options) => {
    if (options) throw new Error("damagingEntity not accepted");
    target.damage.push({ amount, options });
    return true;
  };
  contact(0.5);
  assert.deepEqual(target.damage, [{ amount: 60, options: undefined }]);
});

test("a heavy entity hit at HEAVY_RAM_SPEED or less stops the truck dead", () => {
  const { truck, target, contact } = scene("minecraft:iron_golem");
  contact(HEAVY_RAM_SPEED);
  assert.equal(truck.cleared, 1, "the truck's velocity is cleared");
  assert.equal(truck.impulses.length, 0, "nothing sets it moving again");
  assert.equal(target.impulses.length, 0, "the golem is not shoved");
  assert.equal(target.damage.length, 1);
});

test("a heavy entity whose health cannot be read still halts the truck and takes the hit", () => {
  const { truck, target, contact } = scene("minecraft:iron_golem");
  target.getComponent = (id) => {
    if (id === "minecraft:health") throw new Error("health is not readable");
  };
  assert.equal(contact(HEAVY_RAM_SPEED), true, "halted");
  assert.equal(truck.cleared, 1);
  assert.equal(target.damage.length, 1);
});

test("a heavy entity hit above HEAVY_RAM_SPEED is shoved through with heavy damage", () => {
  const { truck, target, contact } = scene("minecraft:warden");
  contact(HEAVY_RAM_SPEED + 0.01);
  assert.equal(truck.cleared, 0);
  assert.ok(target.impulses[0].z > 0, "the target is shoved forward");
  assert.ok(truck.impulses[0].z < 0, "the truck loses some speed");
  assert.ok(target.damage[0].amount >= HEAVY_RAM_MIN_DAMAGE);
  assert.equal(target.damage[0].options.cause, "entityAttack");
  assert.equal(target.damage[0].options.damagingEntity, truck);
});

test("Molten Tire Trample ignites only before moltenUntil, for heavy and regular targets", () => {
  for (const type of ["minecraft:zombie", "minecraft:iron_golem"]) {
    const burning = scene(type);
    burning.contact(0.5, { tick: 1000, moltenUntil: 1001 });
    assert.deepEqual(burning.target.fire, [{ seconds: 6, useEffects: true }], `${type} burns`);

    const cooled = scene(type);
    cooled.contact(0.5, { tick: 1001, moltenUntil: 1001 });
    assert.equal(cooled.target.fire.length, 0, `${type}: the tires have cooled`);
  }
});

test("the hit cooldown is shared through the map it is given", () => {
  const { target, hitCooldowns, contact } = scene();
  contact(0.5, { tick: 1000 });
  assert.equal(hitCooldowns.get(target.id), 1000);
  contact(0.5, { tick: 1005 });
  assert.equal(target.damage.length, 1, "cooling down at +5");
  contact(0.5, { tick: 1006 });
  assert.equal(target.damage.length, 2, "hit again at +6");
});

test("expired cooldowns are pruned, even on a tick the truck is too slow to trample", () => {
  const { target, hitCooldowns, contact } = scene();
  contact(0.5, { tick: 1000 });
  contact(0, { tick: 1005 });
  assert.equal(hitCooldowns.get(target.id), 1000, "still cooling down at +5");
  contact(0, { tick: 1006 });
  assert.equal(hitCooldowns.size, 0, "expired at +6 and forgotten");
});

test("an entity that throws when read does not spare the entities after it", () => {
  const { truck, target } = scene();
  const broken = createFakeEntity({ location: AHEAD });
  Object.defineProperty(broken, "typeId", { get() { throw new Error("entity is no longer valid"); } });
  const dimension = createFakeDimension();
  dimension.entities.push(truck, broken, target);
  stepContact(truck, dimension, { location: AT, heading: { x: 0, z: 1 }, speed: 0.5, hitCooldowns: new Map(), holds: new Map(), tick: 1000 });
  assert.equal(target.damage.length, 1, "the next entity is still trampled");
});

// Tamed companions as the 2.10 Script API shows them (measured on the dedicated server, run d5985204): a
// tamed wolf has the minecraft:is_tamed component and no longer a minecraft:tameable one; an untamed wolf
// has a tameable whose isTamed is false and no is_tamed. EntityTameableComponent.isTamed (index.d.ts) is
// true for a tamed entity that keeps its tameable component.
function wolf(components) {
  const target = scene("minecraft:wolf");
  target.target.getComponent = (id) => components[id];
  return target;
}

test("a tamed wolf (minecraft:is_tamed) is not trampled; an untamed one is", () => {
  const tamed = wolf({ "minecraft:is_tamed": { typeId: "minecraft:is_tamed" } });
  tamed.contact(0.5);
  assert.deepEqual(tamed.target.damage.map((hit) => hit.amount), [], "tamed: spared");
  const untamed = wolf({ "minecraft:tameable": { typeId: "minecraft:tameable", isTamed: false } });
  untamed.contact(0.5);
  assert.equal(untamed.target.damage.length, 1, "untamed: trampled");
});

test("an entity whose tameable component reports isTamed is not trampled", () => {
  const tamed = wolf({ "minecraft:tameable": { typeId: "minecraft:tameable", isTamed: true } });
  tamed.contact(0.5);
  assert.deepEqual(tamed.target.damage.map((hit) => hit.amount), []);
});

// getRiders() can hold an empty slot for a rider this script runtime cannot see (a simulated player
// spawned by another pack); the riders after it are still riders.
test("a rider seated behind an empty rider slot is still the truck's own rider", () => {
  const rider = createFakeEntity({ typeId: "minecraft:zombie" });
  const truck = createFakeTruck({ location: AT, riders: [undefined, rider] });
  assert.equal(isProtectedTarget(rider, truck), true);
});

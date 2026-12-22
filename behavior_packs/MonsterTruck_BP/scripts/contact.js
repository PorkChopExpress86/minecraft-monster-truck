// What the truck's tires and bumper do to the entities they touch: Tire Trample, Molten Tire
// Trample, heavy collisions (ADR-0008), and the per-truck, per-entity hit cooldown.
// Once per tick truck_tick.js calls refusedGears before driving and stepContact after it;
// landing.js reuses isProtectedTarget and damageEntity for Crush Stomp. Must not import
// @minecraft/server, so node can load it.

import { CONTACT_PERIMETER, TRUCK_LENGTH, TRUCK_WIDTH } from "./geometry.js";

// EntityDamageCause value (@minecraft/server), spelled out so node can load this module.
/** @type {import("./truck_tick.js").DamageCause} */
const ENTITY_ATTACK_DAMAGE = "entityAttack";
// Entities near enough to the truck to be checked against the contact perimeter.
const CONTACT_SEARCH_RADIUS = 4.5;
// Ticks before the same entity can be trampled again.
export const HIT_COOLDOWN_TICKS = 6;
// Ticks after leaving lava during which the tires ignite what they trample (10 s).
export const MOLTEN_TIRE_TICKS = 200;
const MOLTEN_BURN_SECONDS = 6;
// Blocks/tick above which the truck rams a heavy mob; at this speed or less the mob halts the truck.
export const HEAVY_RAM_SPEED = 0.32;
// Half the width of a warden, the narrowest heavy mob the add-on names: a mob whose center is this far
// outside the truck's sides still stands in its path; one pressed against its side does not.
const HEAVY_MOB_HALF_WIDTH = 0.45;
// Blocks beyond the contact perimeter within which a mob still holds the truck: the halt nudges the truck
// back (0.10 blocks, run 7bc5023a), and that must not end the hold it starts.
const HOLD_SLACK = 0.25;
// Least cosine between the nose (or tail) and the way to the mob for driving that way to run into it:
// 45 degrees. A truck that slid sideways into a mob is halted, but both gears lead past it.
const HOLD_ALIGNMENT = Math.SQRT1_2;

/**
 * Damage an entity as the truck, falling back to a plain hit if the engine rejects the options.
 * @param {Pick<import("./truck_tick.js").WorldEntity, "applyDamage">} target
 * @param {number} amount
 * @param {import("./truck_tick.js").DamageCause} cause
 * @param {import("./truck_tick.js").TruckEntity} truck
 */
export function damageEntity(target, amount, cause, truck) {
  /** @type {import("./truck_tick.js").DamageOptions} */
  const damageOptions = { cause, damagingEntity: truck };
  try {
    target.applyDamage(amount, damageOptions);
  } catch {
    try { target.applyDamage(amount); } catch {}
  }
}

function igniteIfMolten(target, moltenUntil, tick) {
  if (moltenUntil && tick < moltenUntil) {
    try {
      target.setOnFire(MOLTEN_BURN_SECONDS, true);
    } catch {}
  }
}

/**
 * The heavy mobs holding a truck, by entity id: each halted it in a low-speed hit while it was
 * moving along heading.
 * @typedef {Map<string, { mob: import("./truck_tick.js").WorldEntity, heading: { x: number, z: number } }>} HeavyHolds
 */

/**
 * Which gears would drive the truck into a heavy mob that holds it. Drops the holds of mobs that
 * died, are gone, or no longer stand in the truck's way.
 * @param {HeavyHolds} holds
 * @param {{
 *   location: import("./truck_tick.js").Vector3,
 *   dimensionId: string,
 *   facing: { x: number, z: number },
 * }} truck facing is the truck's unit nose direction.
 * @returns {{ forward: boolean, reverse: boolean }}
 */
export function refusedGears(holds, { location, dimensionId, facing }) {
  const refused = { forward: false, reverse: false };
  for (const [mobId, { mob, heading }] of holds) {
    let inTheWay = false;
    // Any read of a mob that is gone throws: then it holds nothing.
    try {
      inTheWay = mob.isValid && mob.dimension.id === dimensionId && !isDead(mob) &&
        isInContactPerimeter(mob.location, location, heading, undefined, undefined, CONTACT_PERIMETER + HOLD_SLACK) &&
        isInPath(mob.location, location, heading);
    } catch {}
    if (!inTheWay) {
      holds.delete(mobId);
      continue;
    }
    const alignment = heading.x * facing.x + heading.z * facing.z;
    if (alignment >= HOLD_ALIGNMENT) refused.forward = true;
    if (alignment <= -HOLD_ALIGNMENT) refused.reverse = true;
  }
  return refused;
}

/**
 * Trample or ram every unprotected entity inside the contact perimeter this tick.
 * @param {import("./truck_tick.js").TruckEntity} truck
 * @param {import("./truck_tick.js").WorldDimension} dimension
 * @param {{
 *   location: import("./truck_tick.js").Vector3,
 *   heading: { x: number, z: number },
 *   speed: number,
 *   moltenUntil?: number,
 *   hitCooldowns: Map<string, number>,
 *   holds: HeavyHolds,
 *   tick: number,
 * }} contact heading is the unit direction of travel; speed is blocks/tick; moltenUntil is
 *   the tick Molten Tire Trample ends; hitCooldowns is this truck's own map of entity id -> tick
 *   it last trampled that entity (expired entries are pruned here); holds is this truck's own
 *   map of the heavy mobs holding it, added to here and read by refusedGears.
 * @returns {boolean} whether a heavy mob halted the truck this tick.
 */
export function stepContact(truck, dimension, { location, heading, speed, moltenUntil, hitCooldowns, holds, tick }) {
  for (const [targetId, lastHit] of hitCooldowns) {
    if (tick - lastHit >= HIT_COOLDOWN_TICKS) hitCooldowns.delete(targetId);
  }
  if (calculateTrampleDamage(speed) <= 0) return false;
  let nearbyEntities;
  try {
    nearbyEntities = dimension.getEntities({
      location,
      maxDistance: CONTACT_SEARCH_RADIUS,
    });
  } catch {
    return false;
  }

  let halted = false;
  // Each target gets its own try: one that throws (say, it became invalid) spares no others.
  for (const target of nearbyEntities) {
    try {
      if (isProtectedTarget(target, truck)) continue;
      if (!isInContactPerimeter(target.location, location, heading)) {
        continue;
      }

      // A mob that holds the truck took its hit when it halted it.
      if (holds.has(target.id)) continue;

      const lastHit = hitCooldowns.get(target.id) || 0;
      if (tick - lastHit < HIT_COOLDOWN_TICKS) continue;
      hitCooldowns.set(target.id, tick);

      if (isHeavyEntity(target)) {
        const heavyRes = resolveHeavyCollision(speed, heading);
        if (heavyRes.truckHalted) {
          // Only a living mob in the way stops the truck; one beside or behind it must not pin it.
          if (!isDead(target) && isInPath(target.location, location, heading)) {
            halted = true;
            holds.set(target.id, { mob: target, heading: { ...heading } });
            try {
              truck.clearVelocity();
              truck.applyImpulse(heavyRes.truckPenaltyImpulse);
            } catch {}
          }
        } else {
          try {
            target.applyImpulse(heavyRes.targetImpulse);
            truck.applyImpulse(heavyRes.truckPenaltyImpulse);
          } catch {}
        }

        if (heavyRes.damage > 0) {
          damageEntity(target, heavyRes.damage, ENTITY_ATTACK_DAMAGE, truck);
          igniteIfMolten(target, moltenUntil, tick);
        }
      } else {
        // Regular trample knockback and damage without halting the truck
        const damage = calculateTrampleDamage(speed);
        if (damage > 0) {
          const impulse = calculateKnockbackImpulse(target.location, location, speed);
          try {
            target.applyImpulse(impulse);
          } catch {}
          damageEntity(target, damage, ENTITY_ATTACK_DAMAGE, truck);
          igniteIfMolten(target, moltenUntil, tick);
        }
      }
    } catch {}
  }
  return halted;
}

export function calculateTrampleDamage(speed) {
  // Parked, idling, or crawling (<0.08 blocks/tick) inflicts no damage
  if (!speed || speed <= 0.08) {
    return 0;
  }
  // Dynamic scaling with velocity:
  // 0.15 blocks/tick -> ~18 damage
  // 0.35 blocks/tick -> ~42 crushing damage
  // 0.50 blocks/tick -> ~60 lethal crushing damage
  return Math.round(speed * 120);
}

export function isInContactPerimeter(
  targetLoc,
  truckLoc,
  heading = { x: 1, z: 0 },
  width = TRUCK_WIDTH,
  length = TRUCK_LENGTH,
  perimeter = CONTACT_PERIMETER
) {
  if (!targetLoc || !truckLoc) return false;

  const dx = targetLoc.x - truckLoc.x;
  const dz = targetLoc.z - truckLoc.z;
  const dy = (targetLoc.y !== undefined ? targetLoc.y : truckLoc.y) - truckLoc.y;

  // Must be in vertical range of truck chassis and wheels
  if (Math.abs(dy) > 2.5) {
    return false;
  }

  const hDist = Math.hypot(heading.x, heading.z) || 1;
  const dirX = heading.x / hDist;
  const dirZ = heading.z / hDist;
  const perpX = -dirZ;
  const perpZ = dirX;

  const localForward = dx * dirX + dz * dirZ;
  const localLateral = dx * perpX + dz * perpZ;

  const halfLength = length / 2;
  const halfWidth = width / 2;

  const distForward = Math.max(0, Math.abs(localForward) - halfLength);
  const distLateral = Math.max(0, Math.abs(localLateral) - halfWidth);
  const distanceOutside = Math.hypot(distForward, distLateral);

  return distanceOutside <= perimeter;
}

// Ahead of the truck along its direction of travel and within the width it sweeps. A mob beside the
// truck, under it, or behind it is not in its path.
function isInPath(targetLoc, truckLoc, heading) {
  const dx = targetLoc.x - truckLoc.x;
  const dz = targetLoc.z - truckLoc.z;
  const forward = dx * heading.x + dz * heading.z;
  const lateral = Math.abs(dz * heading.x - dx * heading.z);
  // The truck's collision box is as long as it is wide.
  return forward > TRUCK_WIDTH / 2 && lateral < TRUCK_WIDTH / 2 + HEAVY_MOB_HALF_WIDTH;
}

// A dead mob stays in the world, still valid, for its death animation.
function isDead(mob) {
  return mob.getComponent?.("minecraft:health")?.currentValue <= 0;
}

export function calculateKnockbackImpulse(targetLoc, truckLoc, speed = 0.3) {
  const kx = targetLoc.x - truckLoc.x;
  const kz = targetLoc.z - truckLoc.z;
  const dist = Math.hypot(kx, kz) || 1;

  const normX = kx / dist;
  const normZ = kz / dist;

  const effectiveSpeed = Math.max(0.1, speed);
  const strength = Math.min(1.8, Math.max(0.6, effectiveSpeed * 2.5));

  return {
    x: normX * strength,
    y: 0.25 + effectiveSpeed * 0.3,
    z: normZ * strength,
  };
}

export function isProtectedTarget(target, truck) {
  if (!target) return true;
  if (truck && target.id === truck.id) return true;

  const typeId = target.typeId || "";

  // Vehicles, projectiles, dropped items, xp orbs
  if (
    typeId === "blake:monster_truck" ||
    typeId.includes("projectile") ||
    typeId.includes("arrow") ||
    typeId === "minecraft:item" ||
    typeId === "minecraft:xp_orb" ||
    typeId.includes("boat") ||
    typeId.includes("minecart")
  ) {
    return true;
  }

  // Players are protected (multiplayer friendly fire protection)
  if (typeId === "minecraft:player") {
    return true;
  }

  // Check if rider of the truck
  if (truck && truck.getComponent) {
    try {
      const rideable = truck.getComponent("minecraft:rideable");
      const riders = rideable && rideable.getRiders ? rideable.getRiders() : [];
      if (riders.some((r) => r?.id === target.id)) {
        return true;
      }
    } catch {}
  }

  // Tamed companions (wolves, cats, parrots, horses, etc.)
  if (target.getComponent) {
    try {
      const tameable = target.getComponent("minecraft:tameable");
      if (tameable && tameable.isTamed) return true;
      const isTamed = target.getComponent("minecraft:is_tamed");
      if (isTamed) return true;
    } catch {}
  }

  return false;
}

export function isHeavyEntity(target) {
  if (!target) return false;
  const typeId = target.typeId || "";
  if (typeId === "minecraft:iron_golem" || typeId === "minecraft:warden") {
    return true;
  }
  if (target.getComponent) {
    try {
      const kb = target.getComponent("minecraft:knockback_resistance");
      if (kb && kb.value >= 1.0) return true;
    } catch {}
  }
  return false;
}

export function resolveHeavyCollision(speed, heading = { x: 1, z: 0 }) {
  const hDist = Math.hypot(heading.x, heading.z) || 1;
  const dirX = heading.x / hDist;
  const dirZ = heading.z / hDist;

  if (speed > HEAVY_RAM_SPEED) {
    return {
      truckHalted: false,
      damage: Math.max(50, Math.round(speed * 160)),
      targetImpulse: { x: dirX * 0.7, y: 0.2, z: dirZ * 0.7 },
      truckPenaltyImpulse: { x: -dirX * 0.18, y: 0, z: -dirZ * 0.18 },
    };
  }

  // At or below it: a mob in the truck's way halts it dead
  return {
    truckHalted: true,
    damage: calculateTrampleDamage(speed),
    targetImpulse: { x: 0, y: 0, z: 0 },
    truckPenaltyImpulse: { x: -dirX * 0.05, y: 0, z: -dirZ * 0.05 },
  };
}

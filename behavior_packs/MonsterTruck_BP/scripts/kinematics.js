import { isLiquidBlock } from "./amphibious.js";
import { MAX_PITCH_DEGREES, PITCH_AXLE_SPAN, TRUCK_HEIGHT } from "./geometry.js";

/**
 * Calculates vehicle pitch angle conforming to terrain incline, jump trajectory, or flotation.
 */
export function calculateDynamicPitch({
  frontHeight,
  rearHeight,
  wheelbase = PITCH_AXLE_SPAN,
  currentPitch = 0.0,
  isAirborne = false,
  inLiquid = false,
  verticalVelocity = 0.0,
  horizontalSpeed = 0.0,
  smoothingFactor = 0.20
}) {
  let targetPitch = 0.0;

  if (inLiquid) {
    // Level on liquid: targetPitch stays 0.
  } else if (isAirborne) {
    if (horizontalSpeed > 0.1) {
      const trajAngle = Math.atan2(verticalVelocity, horizontalSpeed) * (180.0 / Math.PI);
      targetPitch = Math.max(-MAX_PITCH_DEGREES, Math.min(MAX_PITCH_DEGREES, trajAngle));
    } else if (verticalVelocity > 0.1) {
      targetPitch = Math.min(MAX_PITCH_DEGREES, verticalVelocity * 25.0);
    } else if (verticalVelocity < -0.1) {
      targetPitch = Math.max(-MAX_PITCH_DEGREES, verticalVelocity * 30.0);
    }
  } else if (frontHeight === null || rearHeight === null) {
    // An axle found no ground within reach: hold the current pitch rather than read it as level.
    targetPitch = currentPitch;
  } else {
    // Ground contour pitch: deltaY between front and rear axle
    const deltaY = frontHeight - rearHeight;
    const rawPitch = Math.atan2(deltaY, wheelbase) * (180.0 / Math.PI);
    targetPitch = Math.max(-MAX_PITCH_DEGREES, Math.min(MAX_PITCH_DEGREES, rawPitch));
  }

  const factor = Math.max(0.0, Math.min(1.0, smoothingFactor));
  const smoothed = currentPitch + (targetPitch - currentPitch) * factor;

  // Whole-degree rounding of a smoothed step stalls up to ~2 degrees short of the target,
  // so always advance at least one degree until the target is reached.
  const target = Math.round(targetPitch);
  let next = Math.round(smoothed);
  if (factor > 0 && next === Math.round(currentPitch) && next !== target) {
    next += Math.sign(target - next);
  }
  return next || 0;
}

// How far below the block the truck is in the ground is still looked for: on steep stairs the engine lifts the
// truck two blocks at a time, leaving the rear axle's ground well below the body.
const GROUND_SEARCH_DEPTH = 6;
// Plants that only grow under water; the block reads as the plant, not as water.
const UNDERWATER_PLANTS = new Set(["minecraft:seagrass", "minecraft:kelp"]);

/**
 * The height of a surface the raycast passes through but the truck does not sink below: a liquid, which floats
 * it, and snow and scaffolding, which hold it up. Undefined for any other block.
 * @param {import("./truck_tick.js").WorldBlock} block
 * @param {number} y the block's height
 * @param {number} truckY
 */
function unseenSurface(block, y, truckY) {
  if (isLiquidBlock(block.typeId) || UNDERWATER_PLANTS.has(block.typeId)) return y + 1;
  // One layer holds nothing up, each further one 1/8 block (run 5ec988bb).
  if (block.typeId === "minecraft:snow_layer") return y + Number(block.permutation.getState("height") ?? 0) / 8;
  // The truck stands on scaffolding, but scaffolding beside or above it is not ground.
  if (block.typeId === "minecraft:scaffolding" && y + 1 <= truckY + 0.01) return y + 1;
  return undefined;
}

/**
 * The height of the surface under (x, z) for a truck at height truckY: the top of the first block that would
 * hold it up, looking down from just under the truck's own height, so that a ceiling it fits under is never
 * ground. Plants, torches, rails and carpets do not count; slabs and other partial blocks count at their real
 * height (docs/agents/bedrock-physics.md, "Block shapes"). Null when there is none within reach.
 * @param {import("./truck_tick.js").WorldDimension} dimension
 * @param {number} x
 * @param {number} truckY
 * @param {number} z
 * @returns {number | null}
 */
export function sampleGroundHeight(dimension, x, truckY, z) {
  const startY = truckY + TRUCK_HEIGHT - 0.05;
  const lowestY = Math.floor(truckY) - GROUND_SEARCH_DEPTH;
  let hit;
  try {
    hit = dimension.getBlockFromRay({ x, y: startY, z }, { x: 0, y: -1, z: 0 },
      { includePassableBlocks: false, maxDistance: startY - lowestY });
  } catch {}
  // A ray that starts inside a block leaves it by its underside: that ground is higher than the truck is tall.
  if (hit?.face === "Down") return startY;

  try {
    for (let y = Math.floor(startY); y > (hit?.block.location.y ?? lowestY - 1); y--) {
      const block = dimension.getBlock({ x, y, z });
      const surface = block && unseenSurface(block, y, truckY);
      if (surface !== undefined) return surface;
    }
  } catch {}
  return hit ? hitHeight(hit) : null;
}

/**
 * The height a downward ray hit a block's top at. The top of a full block reads 0 in faceLocation, not 1.
 * @param {import("./truck_tick.js").WorldRaycastHit} hit
 */
export function hitHeight(hit) {
  const top = hit.faceLocation.y;
  return hit.block.location.y + (top < 0.001 ? 1 : top);
}

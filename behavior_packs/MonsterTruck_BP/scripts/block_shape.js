// What a block is to the truck: how high it holds the truck up, and whether it stands in its way. Shapes come from
// downward raycasts, which the engine answers from the block itself; the few blocks a ray passes through but the
// truck rests on are listed here. All of it is measured in docs/agents/bedrock-physics.md, "Block shapes". Must
// not import @minecraft/server, so node can load it.

const DOWN = { x: 0, y: -1, z: 0 };

export function isLiquidBlock(typeId) {
  if (!typeId) return false;
  const id = typeId.replace("minecraft:", "").toLowerCase();
  return id === "water" || id === "flowing_water" || id === "lava" || id === "flowing_lava";
}

/**
 * The first block straight below a point. A ray that starts inside a block hits that block, with face Down.
 * @param {import("./truck_tick.js").WorldDimension} dimension
 * @param {import("./truck_tick.js").Vector3} from
 * @param {number} maxDistance
 * @param {boolean} [includePassableBlocks] also plants, carpets, pressure plates and the like
 */
export function lookDown(dimension, from, maxDistance, includePassableBlocks = false) {
  return dimension.getBlockFromRay(from, DOWN, { includePassableBlocks, maxDistance });
}

/**
 * The height a downward ray hit a block's top at. The top of a full block reads 0 in faceLocation, not 1.
 * @param {import("./truck_tick.js").WorldRaycastHit} hit
 */
export function hitHeight(hit) {
  const top = hit.faceLocation.y;
  return hit.block.location.y + (top < 0.001 ? 1 : top);
}

/**
 * How far above its own floor a block holds the truck up although a ray passes through it: snow by 1/8 for each
 * layer above the first (run 5ec988bb), scaffolding by its full height. Undefined for any other block.
 * @param {import("./truck_tick.js").WorldBlock} block
 */
export function unseenSupport(block) {
  if (block.typeId === "minecraft:snow_layer") return Number(block.permutation.getState("height") ?? 0) / 8;
  if (block.typeId === "minecraft:scaffolding") return 1;
  return undefined;
}

/**
 * Whether the block at (x, y, z) stands in the way of a truck moving into it with its wheels up to `clearance`
 * above the block's floor. Air, liquids, plants, carpets and thin snow do not.
 * @param {import("./truck_tick.js").WorldDimension} dimension
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} clearance
 */
export function isInTheWay(dimension, x, y, z, clearance) {
  const block = dimension.getBlock({ x, y, z });
  if (!block || block.isAir || isLiquidBlock(block.typeId)) return false;
  const support = unseenSupport(block);
  if (support !== undefined) return support > clearance;
  // From just inside the top of the block's own space, so nothing above it is seen, to just past its floor: the
  // underside a ray leaves a full block by must be within reach.
  const hit = lookDown(dimension, { x: x + 0.5, y: y + 0.99, z: z + 0.5 }, 1);
  return hit?.block.location.y === y;
}

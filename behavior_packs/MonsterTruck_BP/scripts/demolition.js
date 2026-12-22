import { hitHeight } from "./kinematics.js";

// Hard material exclusions: demolition must never destroy these materials
const HARD_EXCLUSIONS = [
  "iron", "stone", "cobblestone", "brick", "granite", "diorite", "andesite",
  "deepslate", "blackstone", "obsidian", "metal", "copper", "gold", "diamond",
  "netherite", "prismarine", "sandstone", "quartz", "purpur", "end_stone",
  "terracotta", "concrete", "bedrock", "dirt", "mud", "sand", "gravel"
];

// Structural wood keywords
const WOOD_KEYWORDS = [
  "log", "wood", "hyphae", "planks", "fence", "gate", "door", "trapdoor"
];

// Shapes that come in every material (tuff and wool slabs, melon stems): wooden only with a wood's name in the id.
const SHARED_SHAPES = ["stairs", "slab", "stem"];
const WOOD_NAMES = [
  "oak", "spruce", "birch", "jungle", "acacia", "mangrove", "cherry", "bamboo", "poplar", "crimson", "warped"
];

// Plantable blocks the foliage words would catch: players plant these, so they stay, wild or planted (ADR-0009).
const SPARED_PLANTS = ["flower_pot", "sapling", "sweet_berry_bush", "chorus_flower", "torchflower"];

export function isFoliage(typeId) {
  if (!typeId) return false;
  const id = typeId.replace("minecraft:", "").toLowerCase();
  if (SPARED_PLANTS.some((plant) => id.includes(plant))) return false;
  return (
    id.includes("leaves") ||
    id.includes("vine") ||
    id === "grass" ||
    id === "tall_grass" ||
    id.includes("fern") ||
    id.includes("flower") ||
    id.includes("bush") ||
    id.includes("azalea") ||
    id.includes("hanging_roots") ||
    id.includes("spore_blossom")
  );
}

export function isDestructibleWoodOrGlass(typeId) {
  if (!typeId) return false;
  const id = typeId.replace("minecraft:", "").toLowerCase();

  for (const exclusion of HARD_EXCLUSIONS) {
    if (id.includes(exclusion)) return false;
  }

  if (id.includes("glass")) return true;

  if (WOOD_KEYWORDS.some((kw) => id.includes(kw))) return true;
  return SHARED_SHAPES.some((shape) => id.includes(shape)) && WOOD_NAMES.some((wood) => id.includes(wood));
}

export const WOOD_MOMENTUM_THRESHOLD = 0.25;
// Foliage is cleared up to 5 blocks high (0..4), wood and glass up to 3.
const MAX_WOOD_HEIGHT = 3;

export function canDemolishWood(effectiveSpeed) {
  return effectiveSpeed > WOOD_MOMENTUM_THRESHOLD;
}

// One point in each quarter of a block: stairs are full height in at least one of them.
const BLOCK_QUARTERS = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];

/**
 * Whether the block at (x, y, z) is no higher than the surface the truck rests on, so part of the road rather
 * than in front of it: a slab or closed trapdoor under a truck driving on them. The rays start just inside the
 * top of the block's own space: a fuller block is left by its underside, and a fence, pane or door is missed.
 * @param {import("./truck_tick.js").WorldDimension} dimension
 * @param {number} surfaceY the truck's height
 */
function isRoadSurface(dimension, x, y, z, surfaceY) {
  return BLOCK_QUARTERS.every(([dx, dz]) => {
    const hit = dimension.getBlockFromRay({ x: x + dx, y: y + 0.99, z: z + dz }, { x: 0, y: -1, z: 0 },
      { includePassableBlocks: true, maxDistance: 1 });
    return hit?.face === "Up" && hit.block.location.y === y && hitHeight(hit) <= surfaceY + 0.01;
  });
}

/**
 * Clear what is in front of the truck this tick: Foliage Shearing (no drops) whenever a driver
 * is seated, Wood Demolition (survival drops) above WOOD_MOMENTUM_THRESHOLD. The surface the truck rests on
 * is not in front of it, and neither is the same surface ahead (#55).
 * @param {import("./truck_tick.js").WorldDimension} dimension
 * @param {{
 *   location: import("./truck_tick.js").Vector3,
 *   heading: { x: number, z: number },
 *   speed: number,
 *   hasDriver: boolean,
 * }} ahead heading: unit direction of travel; speed: blocks/tick.
 */
export function demolishAhead(dimension, { location: loc, heading, speed, hasDriver }) {
  const canWood = canDemolishWood(speed);
  const canFoliage = hasDriver;

  if (!canWood && !canFoliage) {
    return;
  }

  const dirX = heading.x;
  const dirZ = heading.z;
  const perpX = -dirZ;
  const perpZ = dirX;
  const sampledBlocks = new Set();
  const forwardDistances = [0.0, 0.6, 1.2, 1.8, 2.5];
  const lateralOffsets = [-1.2, -0.6, 0.0, 0.6, 1.2];
  const baseY = Math.floor(loc.y + 0.05);
  // Resting on a partial block, the truck's lowest layer is the one its road is made of.
  const onPartialBlocks = loc.y - baseY > 0.01;

  for (const fwd of forwardDistances) {
    for (const lat of lateralOffsets) {
      const px = Math.floor(loc.x + dirX * fwd + perpX * lat);
      const pz = Math.floor(loc.z + dirZ * fwd + perpZ * lat);

      for (let h = 0; h < 5; h++) {
        const py = baseY + h;
        const key = `${px},${py},${pz}`;
        if (sampledBlocks.has(key)) continue;
        sampledBlocks.add(key);

        try {
          const block = dimension.getBlock({ x: px, y: py, z: pz });
          if (!block || block.isAir) continue;

          const typeId = block.typeId;

          // Foliage vaporization (clean without item drops - active at any speed with driver)
          if (canFoliage && isFoliage(typeId)) {
            block.setType("minecraft:air");
          }
          // Structural wood & glass demolition (drops survival items, plays break sound/particles)
          else if (canWood && h < MAX_WOOD_HEIGHT && isDestructibleWoodOrGlass(typeId)) {
            if (h === 0 && onPartialBlocks && isRoadSurface(dimension, px, py, pz, loc.y)) continue;
            dimension.runCommand(`setblock ${px} ${py} ${pz} air destroy`);
          }
        } catch {}
      }
    }
  }
}

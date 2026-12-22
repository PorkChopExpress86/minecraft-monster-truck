// demolition.js's material rules against every block in the game (@minecraft/vanilla-data): which blocks Wood
// Demolition breaks and which Foliage Shearing clears (CONTEXT.md, ADR-0009). The lists below are the
// expected answer, written out in full, so a game update that adds a block either rule catches fails here until
// someone decides whether it belongs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MinecraftBlockTypes } from "@minecraft/vanilla-data";

import { isDestructibleWoodOrGlass, isFoliage } from "../../behavior_packs/MonsterTruck_BP/scripts/demolition.js";

const words = (text) => text.trim().split(/\s+/);

const WOOD = words(`
  acacia_door acacia_double_slab acacia_fence acacia_fence_gate acacia_log acacia_planks acacia_slab
  acacia_stairs acacia_trapdoor acacia_wood bamboo_door bamboo_double_slab bamboo_fence bamboo_fence_gate
  bamboo_mosaic_double_slab bamboo_mosaic_slab bamboo_mosaic_stairs bamboo_planks bamboo_slab bamboo_stairs
  bamboo_trapdoor birch_door birch_double_slab birch_fence birch_fence_gate birch_log birch_planks birch_slab
  birch_stairs birch_trapdoor birch_wood cherry_door cherry_double_slab cherry_fence cherry_fence_gate
  cherry_log cherry_planks cherry_slab cherry_stairs cherry_trapdoor cherry_wood crimson_door
  crimson_double_slab crimson_fence crimson_fence_gate crimson_hyphae crimson_planks crimson_slab crimson_stairs
  crimson_stem crimson_trapdoor dark_oak_door dark_oak_double_slab dark_oak_fence dark_oak_fence_gate
  dark_oak_log dark_oak_planks dark_oak_slab dark_oak_stairs dark_oak_trapdoor dark_oak_wood fence_gate
  jungle_door jungle_double_slab jungle_fence jungle_fence_gate jungle_log jungle_planks jungle_slab
  jungle_stairs jungle_trapdoor jungle_wood mangrove_door mangrove_double_slab mangrove_fence
  mangrove_fence_gate mangrove_log mangrove_planks mangrove_slab mangrove_stairs mangrove_trapdoor mangrove_wood
  oak_double_slab oak_fence oak_log oak_planks oak_slab oak_stairs oak_wood pale_oak_door pale_oak_double_slab
  pale_oak_fence pale_oak_fence_gate pale_oak_log pale_oak_planks pale_oak_slab pale_oak_stairs
  pale_oak_trapdoor pale_oak_wood petrified_oak_double_slab petrified_oak_slab poplar_door poplar_double_slab
  poplar_fence poplar_fence_gate poplar_log poplar_planks poplar_slab poplar_stairs poplar_trapdoor poplar_wood
  spruce_door spruce_double_slab spruce_fence spruce_fence_gate spruce_log spruce_planks spruce_slab
  spruce_stairs spruce_trapdoor spruce_wood stripped_acacia_log stripped_acacia_wood stripped_birch_log
  stripped_birch_wood stripped_cherry_log stripped_cherry_wood stripped_crimson_hyphae stripped_crimson_stem
  stripped_dark_oak_log stripped_dark_oak_wood stripped_jungle_log stripped_jungle_wood stripped_mangrove_log
  stripped_mangrove_wood stripped_oak_log stripped_oak_wood stripped_pale_oak_log stripped_pale_oak_wood
  stripped_poplar_log stripped_poplar_wood stripped_spruce_log stripped_spruce_wood stripped_warped_hyphae
  stripped_warped_stem trapdoor warped_door warped_double_slab warped_fence warped_fence_gate warped_hyphae
  warped_planks warped_slab warped_stairs warped_stem warped_trapdoor wooden_button wooden_door
  wooden_pressure_plate
`);

const GLASS = words(`
  black_stained_glass black_stained_glass_pane blue_stained_glass blue_stained_glass_pane brown_stained_glass
  brown_stained_glass_pane cyan_stained_glass cyan_stained_glass_pane glass glass_pane gray_stained_glass
  gray_stained_glass_pane green_stained_glass green_stained_glass_pane hard_black_stained_glass
  hard_black_stained_glass_pane hard_blue_stained_glass hard_blue_stained_glass_pane hard_brown_stained_glass
  hard_brown_stained_glass_pane hard_cyan_stained_glass hard_cyan_stained_glass_pane hard_glass hard_glass_pane
  hard_gray_stained_glass hard_gray_stained_glass_pane hard_green_stained_glass hard_green_stained_glass_pane
  hard_light_blue_stained_glass hard_light_blue_stained_glass_pane hard_light_gray_stained_glass
  hard_light_gray_stained_glass_pane hard_lime_stained_glass hard_lime_stained_glass_pane
  hard_magenta_stained_glass hard_magenta_stained_glass_pane hard_orange_stained_glass
  hard_orange_stained_glass_pane hard_pink_stained_glass hard_pink_stained_glass_pane hard_purple_stained_glass
  hard_purple_stained_glass_pane hard_red_stained_glass hard_red_stained_glass_pane hard_white_stained_glass
  hard_white_stained_glass_pane hard_yellow_stained_glass hard_yellow_stained_glass_pane
  light_blue_stained_glass light_blue_stained_glass_pane light_gray_stained_glass light_gray_stained_glass_pane
  lime_stained_glass lime_stained_glass_pane magenta_stained_glass magenta_stained_glass_pane
  orange_stained_glass orange_stained_glass_pane pink_stained_glass pink_stained_glass_pane purple_stained_glass
  purple_stained_glass_pane red_stained_glass red_stained_glass_pane tinted_glass white_stained_glass
  white_stained_glass_pane yellow_stained_glass yellow_stained_glass_pane
`);

const FOLIAGE = words(`
  acacia_leaves azalea azalea_leaves azalea_leaves_flowered birch_leaves bush cactus_flower cave_vines
  cave_vines_body_with_berries cave_vines_head_with_berries cherry_leaves cornflower dark_oak_leaves deadbush
  fern firefly_bush flowering_azalea hanging_roots jungle_leaves large_fern mangrove_leaves oak_leaves
  orange_poplar_leaves pale_oak_leaves red_poplar_leaves rose_bush spore_blossom spruce_leaves sunflower
  tall_grass twisting_vines vine weeping_vines wildflowers yellow_poplar_leaves
`);

const ALL_BLOCKS = Object.values(MinecraftBlockTypes);

// What a rule catches beyond the expected blocks, and what it misses.
function difference(rule, expected) {
  const caught = ALL_BLOCKS.filter(rule).map((id) => id.replace("minecraft:", ""));
  return {
    wronglyCaught: caught.filter((id) => !expected.includes(id)).sort(),
    missed: expected.filter((id) => !caught.includes(id)).sort(),
  };
}

test("Wood Demolition breaks wooden blocks and glass, and nothing else in the game", () => {
  assert.deepEqual(difference(isDestructibleWoodOrGlass, [...WOOD, ...GLASS]), { wronglyCaught: [], missed: [] });
});

test("Foliage Shearing clears leaves, vines and wild plants, and spares flower pots and what players plant", () => {
  assert.deepEqual(difference(isFoliage, FOLIAGE), { wronglyCaught: [], missed: [] });
});

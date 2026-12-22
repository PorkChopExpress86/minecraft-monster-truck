# Bedrock engine physics: measured facts

Facts about the Bedrock 1.26.52.3 engine that the driving model and Scenario Runs depend on. No config or API doc states them; each was measured in a Scenario Run, or in a Client Input Run where a section says so. Re-measure (see the end) before changing a value.

## Drag applies before the move

Each tick the engine scales an entity's velocity by a retention factor, then moves it. An impulse that sets horizontal velocity to `v` therefore moves the truck `v × retention`. To cover speed `s`, set velocity to `s / retention`. This is what `driving.js` does on every surface.

| Medium | Horizontal retention | Evidence |
|---|---|---|
| Ground | `0.91 × slipperiness × minecraft:friction_modifier`: 0.6 slipperiness for most blocks (0.628 with the truck's 1.15 modifier); ice and packed ice 0.98, blue ice 0.989, slime 0.8 | 3.58 blocks in 20 ticks without the factor; 7.7 with it (model 7.77). Leaving out the modifier overshot by 15% |
| Water | 0.86 | Velocity 1.1 moved the truck 0.95 blocks/tick |
| Lava | 0.72 | Velocity 1.1 moved it 0.79 blocks/tick |
| Air | 0.91 | Used while a Shoreline Step-Up lifts the truck |

On ice the engine does not apply the modifier: a truck left to slide kept 0.89 of its velocity each tick (0.05 to 0.015 in 10 ticks; 0.91 × 0.98 = 0.892), and one driven at 0.275 covered 0.248 (run 351b82e0). `groundRetention` still multiplies by it and caps the product at 1, so a driven truck covers about 0.9 of its speed on ice.

The truck's `minecraft:movement` value of 0.55 is an engine attribute, not blocks/tick. Engine-driven, the truck covered 1.06–1.12 blocks/tick.

## Collisions zero the velocity into a face

Every tick an entity touches a block face, the velocity component into that face is zeroed. A vertical impulse alone lifts the truck straight up beside a ledge and drops it back. To climb a bank, keep pushing forward until the truck is above the edge: Shoreline Step-Up keeps driving active for 8 ticks after its lift.

## Damage immunity window

A mob hit again within its immunity window (about 10 ticks) takes, and reports in `entityHurt`, only the excess over the earlier hit. A scenario that checks a damage amount must make that hit the first one, as `crush_stomp` does by spawning the mob just before touchdown. Distinguish hit sources by `damageSource.cause` (Crush Stomp `contact`, Tire Trample `entityAttack`), not by amount; armor changes the amount as well. Only the first hit is comparable: `trample` uses a fresh pig per speed and compares those first hits only. A Simulated Player's swings at the truck land one hit every 10 ticks; `attackEntity` returns false in between (`retrieval_full_health`, run 2849f48e).

## Knockback shows on the next move

An impulse applied to a mob (Tire Trample knockback) is not visible in `getVelocity()` from the same tick's `entityHurt` after-event, which reads zero. Measure knockback as the mob's displacement over the following ticks, as `trample` does.

## Heavy mobs: knockback resistance and width

Scripts cannot read an entity's knockback resistance: `getComponent("minecraft:knockback_resistance")` is undefined on an iron golem, warden, ender dragon, creaking, happy ghast, armor stand, ravager and pig, and `getComponents()` does not list it (run f8ee3642, `@minecraft/server` 2.11.0-beta; the 2.10.0 typings do not have it either). `contact.js` therefore names its heavy mobs, and a full-resistance mob from another pack cannot be detected.

The vanilla definitions (`behavior_packs/vanilla*/__brarchive/entities.brarchive` in `bedrock-server-1.26.52.3.zip`, the newest version of each entity) give a `minecraft:knockback_resistance` value of 1 or more to six entities:

| Entity | Value | `minecraft:collision_box` width | Heavy in `contact.js` |
|---|---|---|---|
| `iron_golem` | 1.0 | 1.4 | yes |
| `warden` | 1.0 | 0.9 | yes |
| `ender_dragon` | 100 | 13 | no: a boss; its handling is not decided |
| `creaking` | 1 only while immobile, else 0 | 0.9 | no: full resistance only in that state |
| `happy_ghast` | 1.0 only while immobile, else 0 | 4.0 | no: spared from contact, because it has `minecraft:is_tamed` |
| `armor_stand` | 1.0 | 0.5 | no: not a mob |

The next highest are one sulfur cube variant (`minecraft:sulfur_cube_slow_sliding`) at 0.8 and the ravager at 0.75. `getAABB().extent` read half of each width in the table (run f8ee3642).

## Vertical lifts: the move uses the set velocity, then drag

Unlike horizontal motion, a vertical velocity set by an impulse is moved in full on the next tick. In water an impulse of 0.4 raised the truck 0.419; in lava a 0.75 lift against a bank raised it 0.80. Drag then acts on what is left for the following tick:

Share kept is the next tick's vertical velocity over this tick's, gravity included.

| Medium at the start of the lift | Vertical velocity kept after the first move | Evidence |
|---|---|---|
| Water | 0.71 (0.769 -> 0.544) | Free lift of 0.75 from the surface |
| Lava | 0.04 to 0.32 on 4 of 5 lifts (0.76 -> 0.027 starting 0.96 deep, 0.80 -> 0.255 starting 0.41 deep); 0.79 on the other (0.70 -> 0.556) | Driven truck against a bank 2 above the surface, one lift every 13 ticks |

So a single lift out of lava either stalls (peaks +0.66 to +0.78) or launches (+3.26 from a 0.9 lift). Shoreline Step-Up instead sets the vertical velocity every tick until the truck is over the bank (`SHORELINE_LIFT` in `amphibious.js`). Because each tick's move uses the velocity just set, the climb is the same in both liquids: `shoreline_step` measured a bank 2 above the surface climbed 14 ticks after reaching it, peaking +0.08 over the top, in water and in lava.

## Block shapes: what a downward raycast reports

`dimension.getBlockFromRay` straight down, with `includePassableBlocks: false`, against where a truck comes to rest on the same block (runs 7e8b5905 and 5ec988bb, Bedrock 1.26.71.1). Heights are blocks above the block's own floor.

| Block | Raycast | Truck rests at |
|---|---|---|
| Short and tall grass, flowers, torch, rail, pressure plate, button, web, vines, crops | passes through | 0 (web 0.78) |
| Carpet, moss carpet | passes through | 0.0625 |
| Snow layer, state `height` 0 to 7 | passes through | `height` / 8 |
| Scaffolding | passes through | 1.0 |
| Water, lava, seagrass | passes through, with `includeLiquidBlocks: true` too | floats |
| Bottom slab, bed, closed bottom trapdoor, repeater | 0.5, 0.5625, 0.1825, 0.125 | the same |
| Closed door, open trapdoor, ladder | hit only along the edge the block fills, missed at its middle (run b3f3cf4a) | not tried |
| Farmland and grass path, soul sand | 0.9375, 0.875 | 0.9375 (soul sand not tried) |
| Composter, cauldron | 0.125, 0.3125 (the hollow) | 1.0 |

- Seagrass, kelp and bubble columns read as their own `typeId`, and coral, slabs and stairs can hold water (`isWaterlogged`). `isLiquid` is false for seagrass and kelp. A truck floats in seagrass, kelp, a bubble column and waterlogged coral as in water, and `isOnGround` stays false (runs a2471823 and 60c2917a), so ask `liquidIn` in `block_shape.js`, not the `typeId`.
- On a floor of waterlogged bottom slabs a truck bobs 0.50 to 0.63 above the slabs' floor and reads as on the ground on 2 of 20 ticks; driven as on land it moved 0.8 blocks in 30 ticks, driven as afloat 16.1 (runs f934aa65 and 3792eb28). A truck afloat at a shore of dry slabs level with the surface passes onto them without a lift, in water and lava, in as many ticks as with one, to within 2 (runs 299ec5f6 and 67d12b00). On waterlogged stairs and fences it stands on top, on the ground, as on dry ones (run f934aa65).
- Filling a waterlogged block with air leaves its water behind. Filling again removes that (run 60c2917a; without it the truck floated 1.64 up, run f552872a).
- A full block's top reads `faceLocation.y` 0, not 1 (`hitHeight` in `block_shape.js`).
- A ray that starts inside a block hits that block, with `face` Down and the underside's height. A face exactly at `maxDistance` is missed: from 0.99 up in a full block, a reach of 0.99 finds nothing and 1 finds the underside (runs 6eb2ad56 and 312c23b8).
- With passable blocks included, a pressure plate reads 0.0625 and a snow layer 1/8 more than the truck rests at.

## Falling: the first ticks are slow

A truck driven off a ledge loses 0.12, 0.22, 0.34, 0.44, 0.53, 0.63, 0.72 and 0.81 blocks in its first eight ticks of fall, and `isOnGround` reads false from the first of them (run 1dfbe880). It passes the 0.25 blocks/tick that marks a fall only on the third tick, 0.34 blocks below the ledge. `landing.js` therefore measures a drop from the height the truck last stood at (`restY`).

Driven down steps, the truck does not touch each one. The most height it lost between two ticks with `isOnGround` true (runs 330e144b and 33171fd0):

| Descent | Half throttle | 0.65 | 0.8 | Full |
|---|---|---|---|---|
| 1-block steps 3 apart | not tried | | | 1.0 |
| 1-block steps 2 apart | 1.0 | | | 2.0 |
| Stair blocks, 1:1 | 2.5 | 2.5 | 4.5 | 4.5 |
| 1-block steps 1 apart | 2.0 | 3.0 | 4.0 | 6.0 |

So at speed down a 1:1 flight the truck flies off the top, lands 3 or more blocks lower, and Crush Stomps by the 3-block rule. Measured from the third tick, as before #49, those flights lost 0.34 blocks: 4.0 and more stomped then too, 3.0 did not.

How often one Sneak gets a rider out while W is held down a descent (#58). The truck's motion is from the engine (run edd0e147); an exit was then replayed through `landing.js` on each tick of it, before and after the change. The rest are presses in the air, or on stairs within 8 ticks of a landing from 3 or more blocks:

| Descent | Before | After |
|---|---|---|
| 1-block steps 2, 3, 4, 6 apart, full throttle | 11%, 8%, 12%, 22% | 83%, 88%, 90%, 92% |
| 1-block steps 2 apart, half throttle | 10% | 88% |
| Stair blocks, half throttle | 9% | 84% |
| Stair blocks, full throttle | 9% | 55% |

## A floating truck is never on the ground

`isOnGround` read false on every tick a truck spent in water or lava, after it drove in off a shore level with the surface, 1 or 2 blocks above it, or dropped 8 blocks (runs 5a6ca333 and fcd02222; pool 11 blocks deep). `landing.js` therefore ends a drop when the truck floats, not only when it lands.

| Entry | Fastest fall in water / lava (blocks/tick) | Deepest below the surface |
|---|---|---|
| Level shore | 0.12 / 0.12 | 0.59 / 0.56 |
| 1-block bank | 0.44 / 0.44 | 0.91 / 0.78 |
| 2-block bank | 0.63 / 0.63 | 1.39 / 1.21 |
| 8-block drop | 1.20 / 1.20 | 2.79 / 2.28 |

A truck passes the 0.25 blocks/tick that marks a fall from a 1-block bank up. After an 8-block drop it still floats about 1.5 blocks deep 4 seconds later and rises slowly.

## Liquid motion per tick is noisy

A driven truck's distance per tick in a liquid wobbles even while its commanded speed falls every tick. While coasting in lava, one tick covered 0.14 blocks more than the one before (0.418 then 0.555), with the truck inside the lava block on every tick. Judge acceleration or decay in a liquid on multi-tick means (`liquid_start_*` use 5-tick means).

## Script runtimes

Seats follow the rider list: `getRiders()[0]` sits in the Driver Seat, and when the driver leaves, the passenger slides into it (run bc1ec0a3: after `ejectRider(driver)` the passenger sat at +0.45, the driver's side). `addRider` appends and takes effect at once. `ejectRider` takes effect at the end of the tick: the rider stays in `getRiders()` until then, and `addRider` on them returns false, so a rider cannot be taken off and put back in the same tick (run bc1ec0a3). `reseat` in `landing.js` therefore puts the returning rider on, takes off the riders who sat behind them, and puts those back the next tick.

**Dismount placement** (run bd5d8c33, a truck facing +Z). A seated rider is 0.75 above the truck's middle, 0.15 ahead of it and 0.45 to its side (driver +X, passenger -X). `ejectRider` sets either rider down at the same spot, (0.45, 0, -0.85) from the truck's middle, 0.96 blocks away and on the ground; the add-on sees the exit on the next tick. Ejected from a truck driven at top speed (1.16 blocks/tick) the rider is 1.15 blocks from the middle when the add-on sees them, and 1.55 when it was reversing (0.39 blocks/tick); the gap then grows by the truck's speed every tick. While the truck moved, a seated rider's lateral offset read a block off (-0.55 and +1.45 instead of +0.45); not investigated. `player.teleport` and `/tp` on a seated rider both dismount them and leave them at the destination (30 blocks away: 30.0 from the truck on every following tick). A teleport into the nether keeps the rider in `getRiders()` for 2 more ticks, then drops them, 190 blocks from the truck in `minecraft:nether`. `SNEAK_EXIT_REACH` in `landing.js` (3 blocks, same dimension) tells a Sneak exit from a teleport; without it the 1.0.14 candidate pulled every such rider back to the door, from the nether too (the same run, C2 and D2).

**Removing a ridden truck** (full run e3e36d5b on 06f6338; `door_dismount` and `reseat_keeps_seats` alone in runs 9bb7b4bb, with that commit's pack, and 1b7a65e6, with the 1.0.14 pack). `truck.remove()` with the driver seated, then `player.teleport` on that driver in the same tick: the teleport is lost and the driver stays where the seat was, on the ground beside the truck's spot ((0.95, -60, 4.65) instead of the park spot (-9.5, -3.5)). The add-on plays no part: the 1.0.14 pack, which no longer moves teleported riders, did the same. Scenario Runs met this when `door_dismount` ended by removing a truck its driver still sat in. The next scenario, `reseat_keeps_seats`, filled its stone mesa over that spot, and the driver took 2 suffocation damage 7 ticks in and regenerated 1. That was the unexplained 19/20 in runs dc14d37c, 075a0cce and 08ca30f0. It was not hunger: hunger stayed at 20 through full run e6ef0142. `testing/scenarios/main.js` now parks the driver a tick after a scenario ends, and fails a scenario whose driver did not arrive at the park spot. On the old `door_dismount` with the 1.0.14 pack, the driver then started on the park spot and ended `reseat_keeps_seats` at 20/20 (run b0414bbe); with the check but without the later park, the check failed: "Simulated Driver started 13.25 blocks from where it was parked" (run f0a88a5b).

A GameTest simulated player exists as a player object only in the script runtime that spawned it; other packs see `undefined` (ADR-0016). It never reports `inputInfo` movement or button state. Setting `isSneaking` on a seated simulated player does not dismount it; `sneakOut` (used by `seat_swap` and `door_dismount`) ejects the sneaking rider with `ejectRider`, so the add-on still sees a Sneak exit. Its item uses (`useItemOnBlock`) are rate-limited: a use right after a registered one returns false for up to 8 ticks, so `spawn_sources` retries every tick.

## The real client (Client Input Run)

Measured in the Linux client 1.26.52.3 (flatpak mcpelauncher) through `./test-addon.sh Client` (ADR-0019). The dedicated server shows none of these.

- **Riding and Sneak.** A riding player never reads `isSneaking`, and the Sneak button reads Released while riding and for the ticks after a Sneak dismount. The only sign of a Sneak exit is the rider leaving the seat. `landing.js` therefore treats any exit on steady ground, without Jump, that leaves the rider within `SNEAK_EXIT_REACH` of the truck in its dimension as Sneak (Dismount placement above).
- **An undone exit is invisible to the probe.** The add-on puts the rider back before the harness probe runs, so `lost` stays 0 (run 1640da8e). To show that a Sneak was undone, time the press against the event (`grounded`) and look at the seat afterwards, as `sneak_after_small_step` does.
- **Mount texts** (#52). On boarding, the client looks up `action.hint.exit.scheme.<identifier>` for touch controls or `action.hint.exit.console.<identifier>` for others, then `action.hint.exit.<identifier>`, and shows that key itself when it is missing too (read from the 1.26.52.3 client's code; the raw key seen in run bdd70663). A mount's prompt is its `interact_text` key; on touch, that key with `.touch` added when it exists. The Linux client shows the touch forms, even with a keyboard in use. The prompt button shows only with `ctrl_interactionModel:1` and the crosshair on the mount within about 2.4 blocks.
- **Riding and Space.** Minecraft dismounts a rider of a plain `minecraft:rideable` who presses Space. The Jump button reads Pressed on the tick before that exit and for 4 or more ticks after it (`SPACE_EXIT_GRACE_TICKS` in `truck_tick.js`). The add-on now keeps Jump off for seated players (below), and keeps the re-seat as a backstop.
- **Input permissions while riding** (#40, run a7547b52, add-on re-seat disabled). With the Jump input permission disabled (`player.inputPermissions.setPermissionCategory(InputPermissionCategory.Jump, false)`, or `/inputpermission set @s jump disabled`), Space no longer dismounts: the rider stayed seated on every tick, and `inputInfo` still reads the Jump button as Pressed, so the handbrake input survives. With the Dismount permission disabled instead, Space still dismounts and Sneak no longer does (the API notes players "can still jump off").
- **Entity roofs are not floors.** A player teleported 2.3 blocks above the floating truck (its collision box is 1.95 tall) fell straight through it into the water (dz -0.80 kept, dy -1.03 then -1.94). The truck's collision box does not hold players up, so a Sneak exit over liquid sets them down on dry land instead (`findDryLanding` in `amphibious.js`).
- **Virtual keys.** A uinput Shift (left or right) never registers as Sneak, though it works as a modifier and a real Shift sneaks; the run binds Sneak to K. Virtual mouse motion turns the view only while the pointer is over the game window. Keys meant to be held together must go down together: a focus check between presses holds the first key alone for its latency.
- **Chat.** `/` opens chat with "/" prefilled but the box unfocused; Enter focuses it, typed text then lands, and Enter sends. Enter before the chat screen shows closes it.
- **Timing a check.** A truck dropped from rest falls 32 blocks in about 1.4 s (`--diag` run 81a440e5). While keys are held, a focus check that also sends two WebSocket queries comes about every 0.6 s (runs 9d4bbbd3, 42808732); with `--trace` a sample comes about every 1 s. A check that must see the game mid-event needs the event to last several of those: `sneak_during_drop` drops 32 blocks, not 6 or 12, and runs that drove off a ledge first saw the truck land before Sneak went down.
- **Commands over `/connect`.** `summon <entity> x y z <yaw> <pitch>` is a syntax error in the client (it works on the dedicated server): summon, then `tp` to set facing. `fill` that changes nothing, and `kill` with no targets, return a non-zero status. Commands need the add-on's packs deployed in the world, or add-on entity names fail to parse.

## Measuring

- Rerun one scenario: `./test-addon.sh Scenarios --only <name>`.
- Real-client input: `./test-addon.sh Client --trace --only <check>` records the harness probe's scores (`riding`, `lost`, `sneaking`, `sneak_button`, `jump`) about 1.5 times a second during every key hold (each sample is one WebSocket query per score; `lost` counts every tick in between), under each check's `trace` in `report.json`. To measure something new, publish it as a score in `testing/harness/client_probe.js` and add it to `TRACE_SCORES` in `scripts/client_checks.py`.
- One-off real-client measurements: write a file whose `CHECKS` dict maps names to `check(ctx)` functions (`ctx` is `scripts/client_checks.py`'s `Context`) and run `./test-addon.sh Client --diag <file>`; each check's returned detail, such as a JSON dump, lands in `report.json`.
- Tag temporary instrumentation in code with `TEMP-DIAGNOSTIC`; the pre-commit hook refuses any staged file that contains it.
- Put a per-tick trace in the failure message rather than logging it: any non-marker WARN/ERROR line fails a run. `liquid_crossing` in `testing/scenarios/scenarios.js` records `[tick, z, y, vy]` past z=35.
- Retention = distance moved in a tick ÷ the horizontal velocity set just before it. A driven truck that crawls far below its target speed suggests a missing retention factor, because the "blocked by a wall" speed reset fires every tick.

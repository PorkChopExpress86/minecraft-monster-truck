# Monster Truck Proving Ground & Verification Checklist

This guide is the manual half of acceptance for the Monster Truck Add-on in Minecraft Bedrock Edition. Most rows list what a person has to see, hear, or feel in the real client. Six rows need no person: 3, 26, 27, 28 and 29 are closed by an automated run and 14 by a Windows run ([Which rows a run closes](#which-rows-a-run-closes)). What a Scenario Run or client check already asserts is named beside each item, so the tester checks the residue, not the whole mechanic again. The full automated/manual mapping is in [ACCEPTANCE_COVERAGE.md](ACCEPTANCE_COVERAGE.md).

## 1. Installation & World Setup

### Manual Setup
1. Run the packaging build:
   ```bash
   python scripts/package_addon.py
   ```
   or install straight into the local client with `python scripts/install_addon.py`.
2. On Windows, double-click `dist/MonsterTruck.mcaddon` to launch Minecraft and import both packs.
3. Open Minecraft Settings → Creator:
   - Enable **Enable Content Log GUI**
   - Enable **Enable Content Log Files**
4. Create a new test world in **Creative Mode**.
5. In World Settings:
   - Go to **Behavior Packs** → Activate **Monster Truck Behavior**.
   - Confirm that **Monster Truck Resources** is automatically activated under Resource Packs (linked via dependency UUID).

### Automated Acceptance Run
The qualifying automated result (ADR-0018, ADR-0021) is a Static run, a full Scenario Run, a Client Input Run, and a Linux Client Smoke Run on one revision and add-on version. One command runs all four under one run identifier; keep the desktop idle while it runs:
```bash
./test-addon.sh All
```
Reports, logs, and screenshots are saved to `dist/bedrock-tests/<run-id>/`. Scenario Runs drive the truck with a Simulated Driver through the add-on's input seam and assert gameplay (ADR-0016, ADR-0017); the Client Input Run presses real keys in the real client and judges its camera and palette screenshots; the Client Smoke Run proves the packs load and that its screenshots show the trucks. On Windows, `.\Test-Addon.ps1 -Mode Game` runs the Windows Client Smoke Run (see [Windows testing setup](WINDOWS_TESTING.md)), which also checks the `/summon blake:monster_truck` equivalent spawn, all sixteen color spawn events, and destruction outcomes. Acceptance needs it only for row 14, the content log. See [Linux testing](LINUX_TESTING.md) for what a green Scenario Run cannot see.

## 2. In-Game Proving Ground Obstacle Course

Construct a small proving track with the following obstacles:
- **Flat Pavement**: 20-block smooth stone straightaway.
- **Single-Block Terraces**: 1-block stone steps leading up an incline.
- **Two-Block Ledge and Three-Block Wall**: A climbable ledge followed by a taller barrier.
- **Drops**: A 2-block ledge, a 4-block ledge, and a 30+ block cliff onto stone.
- **Slopes & Ramps**: Stairs, slabs, and a natural hill.
- **Passage**: A 3-block wide gateway.
- **Water and Lava Pools**: Deep enough to float, with 1-, 2-, and 3-block banks.

---

## 3. Verification Checklist

Record the run header once. Mark each row Pass or Fail and note where its evidence (run ID, ticket, screenshot, clip, or note) is kept. Record each manual check under [Manual check results](#manual-check-results), with the versions it passed on.

| Evidence field | Value |
|---|---|
| Release being accepted: repository revision and working-tree state | |
| Release being accepted: packaged add-on version | |
| Automated run (`./test-addon.sh All`) identifier, and its client and server versions | |
| Windows run (`.\Test-Addon.ps1 -Mode Game`) identifier, and the Minecraft version on its title screen | |

### Which rows a run closes

- **Rows 3, 26, 27, 28 and 29** are closed by a passing `./test-addon.sh All` run on the release being accepted. Record its run ID in the row.
- **Row 14** is closed by a Windows Client Smoke Run on the same release whose content log is non-empty and holds no error or warning except the harness's own `[ADDON_TEST]` PASS line. Record its run ID in the row.
- **Every other row needs a person**, even where part of it is automated.

A manual check that passed on add-on 1.0.17 or later still counts, unless a later change to the add-on could have affected it; then it is repeated. The automated run and the Windows run must be on the release being accepted. (Maintainer decisions, 2026-12-22, #31.)

"Automated" names the Scenario Run (`testing/scenarios/scenarios.js`), Client Input Run check (`scripts/client_checks.py`) or test that asserts the item or part of it; "—" means nothing automated covers it.

| Test Item | Automated | Verification Procedure | Expected Outcome (what a person confirms, or what the run that closes the row asserts) | Pass/Fail | Evidence |
|---|---|---|---|:---:|---|
| **1. Spawn Egg Item** | — | Open Creative inventory → Nature / Spawn Eggs. | Custom 16x16 monster truck silhouette egg appears named "Spawn Monster Truck". | [ ] | |
| **2. Egg Placement** | `spawn_sources` (200 Creative placements by a simulated player: one truck each, and all 16 colors come up; nothing checks how they look) | Use the spawn egg on a flat surface several times. | Trucks spawn cleanly with correct geometry and visibly varied paint colors (Randomized Spawn Egg Placement). | [ ] | |
| **3. Slash Command** | `spawn_sources` (the real `summon` command: exactly one truck within 8 blocks of the spot, its color red); Client Input Run `third_person_view` and `cab_sightline` (a summoned truck shows red paint in the real client) | None by hand: the checks run `/summon blake:monster_truck`. | One red truck appears near the commanded spot. **Closed by a passing `./test-addon.sh All` run; no manual check needed.** | [ ] | |
| **4. Driver Mounting** | `seats` | Approach the truck's left door and interact (Right-click / "Drive" prompt); have a second player take the other seat. | On getting in, a hint names your Sneak key, "Press [Sneak key] to get out", not raw text such as `action.hint.exit`. Player sits in the Driver Seat on the front-left per ADR-0006 and ADR-0012; the second player sits in the Passenger Seat alongside. | [ ] | |
| **5. Third-Person View** | Client Input Run `third_person_view` (the chase camera shows the truck) | Switch camera to third-person back view (F5). | Elevated chase camera over the roof and tailgate. | [ ] | |
| **6. Cab Interior View** | Client Input Run `cab_sightline` (hood below, open sky above, no roof in the view) | Switch camera to first-person view while seated in the Driver Seat. | Eye line is level with the transparent windshield, clear forward sightline over the hood, no roof clipping per ADR-0012. | [ ] | |
| **7. WASD Driving** | `seats`, `steering` (through the input seam); Client Input Run `w_drives`, `a_turns_left`, `d_turns_right`, `s_brakes_and_reverses` (real W, A, D, S keys; mouse look is not key-tested) | Press `W` (forward), `S` (brake, then reverse), `A` (steer left), `D` (steer right); look around with the mouse while driving. | W reaches about 22 blocks/s in about 1.5 s and coasts to a stop on release; **A steers left and D steers right**; the truck turns only while moving, in a wider arc at speed; looking around never steers; parked, A/D turn the wheels without spinning the truck per ADR-0017. Throttle and steering feel controllable. | [ ] | |
| **8. 1-Block Auto-Step** | `incline_pitch` (stairs) | Drive directly forward into a 1-block high stone ledge. | The climb looks smooth (Controlled Auto-Step), with no visible lurch or launch. | [ ] | |
| **9. 2-Block Ledge / 3-Block Wall** | `auto_step` | Drive into the two-block ledge and then the three-block wall, with both seats occupied. | The two-block climb looks smooth with no hop; the stop at the three-block wall does not eject or hurt either rider. | [ ] | |
| **10. Wheel Rotation & Dynamics**| `wheel_roll` (the wheel speed and rear-wheel lock sent to the client); Client Input Run `wheel_views` saves side-on shots of a reverse and a slide on Space | Watch the wheels from outside while driving forward, reversing with `S`, holding Space at speed, coasting to a stop, and parked. | The wheels roll the way the truck moves, faster at higher speed, and rest when it rests; on Space the rear wheels stand still while the front ones keep rolling; the chassis bobs subtly. | [ ] | |
| **11. Dynamic Incline Pitch** | `incline_pitch` (the `blake:pitch_angle` value on slopes), `level_on_flat` (level over plants, thin blocks and under a 2-block ceiling) | Drive up and down natural hills, stairs, and 2-block terraces. | The chassis and wheels visibly tilt with the slope, transitions look damped rather than snapping, and the truck sits level on flat ground per ADR-0014. | [ ] | |
| **12. Coordinated 4WS** | `steering` (the `blake:steer_angle` value) | Hold A or D while moving forward and reversing, and while parked. | Front wheels visibly turn toward the pressed key, rear wheels counter-steer, and both spring back on release per ADR-0014 and ADR-0017. | [ ] | |
| **13. Dismount** | Client Input Run `sneak_dismounts`, `space_sneak_exits` (on land), `sneak_exits_afloat` (set down on the pool's edge), `sneak_during_drop` (kept seated through a drop until landing), `sneak_stays_seated_over_lava` (no land within 4 blocks: kept seated; fails with the lava re-seat disabled, run 38228859), `sneak_after_splash` (after a drop into water), `sneak_after_small_step` (right after a 1-block step down) | Press Sneak / Left Shift to dismount, on land and while floating. | Player exits cleanly onto adjacent solid ground; over liquid onto the nearest dry land within 4 blocks, or stays seated over lava with none in reach (swims in water), without suffocating. Automated with the run's Sneak key (K); try your real Left Shift. | [ ] | |
| **14. Content Log** | Windows Client Smoke Run (`game.stages.content_logs` in its `report.json`). A pass on Linux is not evidence of a clean client log: that client writes the log only in 4 KB blocks, so the copy a Client Smoke Run collects has been empty in every saved run, and a longer session leaves one that may be cut off | On Windows, run `.\Test-Addon.ps1 -Mode Game` on the release being accepted and open `content.log` in its run directory. | The content log is non-empty and holds no error or warning except the harness's own `[ADDON_TEST]` PASS line. **Closed by that Windows run; no other check needed.** | [ ] | |
| **15. 16 Paint Colors** | `dye_repaint` (all 16 dyes set the color); Client Input Run `palette_screenshots` checks each color's paint event (not a dye) shows that color's paint texture in the real client | Sneak and interact holding each of the 16 vanilla Minecraft dyes in turn. | Body, hood, and wheel-hub accents visibly switch to the matching Textured Color Swatch for every dye; the dye is not consumed per ADR-0013. | [ ] | |
| **16. Mount After Painting** | `dye_repaint` (no mount while sneaking) | Stop sneaking and interact normally after repainting. | Driver mounting and driving continue to work. | [ ] | |
| **17. Handbrake Drift** | `handbrake` (stop, hold, drift, grip, rider retention through the input seam) | At speed, hold Space straight ahead; then hold Space while steering; then release. | **Space never dismounts** and the driver stays visibly seated (#32). The straight stop looks hard and straight; the drift visibly swings the rear out; grip returns within about half a second; the drift feels controllable per ADR-0017. | [ ] | |
| **18. Crush Stomp Landing** | `crush_stomp` (4- and 3-block drops crush, 2-block does not, driver unhurt), `downhill_no_stomp` | Drive off the 4-block ledge onto hostile mobs with a tamed pet and another player nearby, then off the 2-block ledge. | The landing plays the explosion sound and particles, mobs are visibly knocked outward, and the pet and the other player are unharmed. | [ ] | |
| **19. Shock Absorption** | `shock_absorption` (16-block drop, truck and driver unhurt) | Drive off the 30+ block cliff onto solid stone. | The pneumatic vent sound plays and dust puffs at all four wheels per ADR-0013; the driver stays visibly seated. | [ ] | |
| **20. Amphibious Flotation** | `flotation_water`, `flotation_lava` (floats, overland speed, rider shielded) | Drive into deep water and a lava lake. | The truck floats visibly level at the waterline; splash or lava wake particles and splash/fizz sounds play; no fire overlay on the riders per ADR-0010 & ADR-0011. | [ ] | |
| **21. Shoreline Step-Up** | `shoreline_step` (flush, 1- and 2-above banks climbed within 20 ticks in water and lava, peak at most +0.5 over the top); `shoreline_uneven_water`, `shoreline_uneven_lava` (banks of uneven height); `flotation_water`, `flotation_lava` (1-above bank at speed) | Drive forward from water or lava into a 1-block bank and a 2-block bank. | The climb looks like a climb, not a hop or a teleport, per ADR-0011. Climbing itself is automated. | [ ] | |
| **22. Molten Tire Trample** | `flotation_lava` (iron golem ignites) | Traverse lava, then ram hostile mobs on land within 10 seconds. | Struck mobs visibly catch fire per ADR-0010. | [ ] | |
| **23. Wood Demolition** | `demolition` (planks, glass and a wooden slab cleared at speed; stone, tuff and wool slabs, and parked contact spared), `road_surface` (a wooden slab or trapdoor road stays under the truck) | Drive forward into logs, planks, fences, or glass at speed. | Blocks break with standard breaking sounds and drop collectable items per ADR-0009. | [ ] | |
| **24. Foliage Shearing** | `foliage_shearing` (canopy cleared at rest; a flower pot and a sapling spared) | Drive into tree leaves or hanging vines at low speed. | Foliage clears on contact with no item drops per ADR-0011. | [ ] | |
| **25. Input Release in Liquid** | `liquid_start_water`, `liquid_start_lava` (no drift at rest, W starts it, A/D turn it, speed decays to a stop on release) | From rest in water and lava, hold W, steer with A/D, then release. | Starting, steering, and coasting to a stop feel like land driving. The mechanics are automated. | [ ] | |
| **26. Three-Block Shoreline Boundary** | `shoreline_wall` (a bank 3 above the surface in water and lava; a bank 1 above with a part 3 above on the left in both, and on the right in water) | None by hand. | Driven against the wall for at least 20 ticks, the truck is not lifted over it and stays afloat with the driver seated. **Closed by a passing `./test-addon.sh All` run; no manual check needed.** | [ ] | |
| **27. Two-Seat High Drop** | `two_seat_drop` (8-block drop with both seats taken, then falls on foot); `shock_absorption` (16-block drop, driver only) | None by hand. | Neither rider nor the truck takes fall damage and both riders stay seated; after they leave, a 6-block fall on foot hurts both. No check drops two riders 30 blocks. **Closed by a passing `./test-addon.sh All` run; no manual check needed.** | [ ] | |
| **28. Retrieval** | `retrieval` (fatal swing at a worn-down truck); opt-in `retrieval_full_health`, not part of All (Sharpness V netherite sword swings from full health to the fatal blow, run 2c70e654) | None by hand. | A player's real swings at a truck worn down to its last point of Durability drop exactly one Monster Truck Vehicle Item and no Scrap. **Closed by a passing `./test-addon.sh All` run; no manual check needed.** | [ ] | |
| **29. Catastrophic Destruction** | `retrieval` (explosion, lava, fire and a zombie's blow, all as scripted damage; a real lightning bolt on a worn-down truck) | None by hand. | Each drops Scrap and no Vehicle Item. Doubled Scrap is not checked. **Closed by a passing `./test-addon.sh All` run; no manual check needed.** | [ ] | |
| **30. Tire Trample Scaling** | `trample` (parked safe, fast hits harder than slow) | Contact the same mob type while parked and at low, medium, and high speeds; drive past a tamed pet and another player. | Damage visibly rises with speed and mobs are knocked outward; the pet and the player are untouched; a stopped truck does not attack. | [ ] | |
| **31. Multiplayer** | `seats`, `seat_swap` (two simulated players take both seats, then swap; the passenger's W does not move the truck and the driver's does) | Two players: one drives, one rides as passenger, then swap; a third player watches from outside. | Both riders see each other seated; the passenger cannot steer; the watcher sees the truck, wheels, steering, and paint move in sync without rubber-banding. | [ ] | |
| **32. Engine Audio** | Static only | Idle parked with a driver, then drive. | The idle sound plays when parked and the drive sound while moving, switching cleanly. | [ ] | |

### Manual check results

One line for each check ticket, with the versions that check itself passed on.

| Ticket | Row | Result | Add-on version | Minecraft version | Date and evidence |
|---|---|---|---|---|---|
| #60 | 13 | | | | |
| #61 | 13 | | | | |
| #62 | 13 | | | | |
| #63 | 17 | | | | |
| #64 | 17 | | | | |
| #65 | 17 | | | | |
| #66 | 17 | | | | |
| #67 | 18 | | | | |
| #68 | 19 | | | | |
| #69 | 17 | | | | |
| #70 | 13 | | | | |
| #71 | 13 | | | | |
| #72 | 20 | | | | |
| #73 | 20 | | | | |
| #74 | 20 | | | | |
| #75 | 21 | | | | |
| #76 | 21 | | | | |
| #77 | 21 | | | | |
| #78 | 25 | | | | |
| #79 | 25 | | | | |
| #80 | 15 | | | | |
| #81 | 16 | | | | |
| #82 | 1, 2 | | | | |
| #83 | none (crafting) | | | | |
| #84 | 7 | | | | |
| #85 | 11 | | | | |
| #86 | 8, 9 | | | | |
| #87 | 6, 11 | | | | |
| #88 | 5, 6 | | | | |
| #89 | 12 | | | | |
| #90 | 30 | | | | |
| #91 | 22 | | | | |
| #92 | 23 | | | | |
| #93 | 24 | | | | |
| #94 | 32 | | | | |
| #95 | 32 | | | | |
| #96 | 10 | | | | |
| #97 | 11 | | | | |
| #98 | none (ADR-0009) | | | | |
| #99 | none (ADR-0009) | | | | |
| #100 | 4 | | | | |
| #101 | 4, 31 | | | | |
| #102 | 31 | | | | |
| #103 | 31 | | | | |
| #104 | 13 | | | | |
| #105 | 17 | | | | |
| #106 | 9 | | | | |

## Acceptance evidence

A qualifying release record is one automated run under ADR-0018 and ADR-0021 and one Windows run for row 14, both on the revision and packaged add-on version of the release being accepted, plus this checklist with every row passed. If only the Windows run's screenshots or shutdown fail, run it again. A manual check that passed on add-on 1.0.17 or later still counts, unless a later change to the add-on could have affected it; then it is repeated. A static-only result, an automated or Windows run on another build, or a checklist with a row left open does not qualify the release. Field definitions are in [ACCEPTANCE_COVERAGE.md](ACCEPTANCE_COVERAGE.md#evidence-record).

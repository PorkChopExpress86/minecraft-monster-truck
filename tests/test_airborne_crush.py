import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent

# Crush Stomp landings (drop of 3+ blocks measured from where the fall began, damage,
# shockwave, protected targets) are behaviour-tested through tickTruck in
# tests/js/truck_tick.test.mjs.

def test_crush_stomp_protections_and_damage_via_node():
    node_exe = shutil.which("node")
    if not node_exe:
        pytest.skip("node is not installed")

    script = r'''
import assert from 'node:assert/strict';
import {
  CRUSH_STOMP_DAMAGE,
  calculateShockwaveImpulse
} from './behavior_packs/MonsterTruck_BP/scripts/landing.js';
import { isProtectedTarget } from './behavior_packs/MonsterTruck_BP/scripts/contact.js';

// 1. Crush Stomp damage >= 60
assert.ok(CRUSH_STOMP_DAMAGE >= 60, `Crush damage must be at least 60, got ${CRUSH_STOMP_DAMAGE}`);

// 2. Protections: players and tamed companions spared
assert.ok(isProtectedTarget({ typeId: "minecraft:player" }, { id: "truck1" }));
assert.ok(isProtectedTarget({ typeId: "minecraft:wolf", getComponent: (id) => (id === "minecraft:tameable" ? { isTamed: true } : undefined) }, { id: "truck1" }));
assert.ok(!isProtectedTarget({ typeId: "minecraft:zombie" }, { id: "truck1" }));
assert.ok(!isProtectedTarget({ typeId: "minecraft:creeper" }, { id: "truck1" }));

// 3. Radial shockwave impulse
const truckPos = { x: 0, y: 64, z: 0 };
const mobPos = { x: 2, y: 64, z: 2 };
const impulse = calculateShockwaveImpulse(mobPos, truckPos, 1.5);
assert.ok(impulse.x > 0, "Impulse X must be outward");
assert.ok(impulse.z > 0, "Impulse Z must be outward");
assert.ok(impulse.y > 0, "Impulse Y must have upward shockwave lift");
'''
    res = subprocess.run([node_exe, "--input-type=module", "-e", script],
                         cwd=str(REPO_ROOT), capture_output=True, text=True)
    assert res.returncode == 0, res.stderr

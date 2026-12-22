import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent

def test_heavy_collision_contracts():
    node_exe = shutil.which("node")
    if not node_exe:
        pytest.skip("node is not installed")

    script = r'''
import assert from 'node:assert/strict';
import {
  HEAVY_RAM_MIN_DAMAGE,
  HEAVY_RAM_SPEED,
  isHeavyEntity,
  resolveHeavyCollision
} from './behavior_packs/MonsterTruck_BP/scripts/contact.js';

// 1. Heavy entity detection
assert.ok(isHeavyEntity({ typeId: "minecraft:iron_golem" }));
assert.ok(isHeavyEntity({ typeId: "minecraft:warden" }));
assert.ok(!isHeavyEntity({ typeId: "minecraft:zombie" }));
assert.ok(!isHeavyEntity({ typeId: "minecraft:skeleton" }));
assert.ok(!isHeavyEntity({ typeId: "minecraft:pig" }));

// 2. At or below HEAVY_RAM_SPEED the hit is no ram
const lowSpeedResult = resolveHeavyCollision(HEAVY_RAM_SPEED, { x: 1, z: 0 });
assert.equal(lowSpeedResult.rams, false, "Low speed collision should not push through");

// 3. Top-speed collision (shoves target, applies deceleration penalty, heavy damage)
const topSpeedResult = resolveHeavyCollision(HEAVY_RAM_SPEED + 0.01, { x: 1, z: 0 });
assert.equal(topSpeedResult.rams, true, "Top speed collision should push through");
assert.ok(topSpeedResult.damage >= HEAVY_RAM_MIN_DAMAGE, "Top speed ramming should deal heavy damage");
assert.ok(topSpeedResult.targetImpulse.x > 0, "Target impulse should be in forward direction");
assert.ok(topSpeedResult.truckPenaltyImpulse.x < 0, "Truck penalty impulse should be backward");
'''
    res = subprocess.run([node_exe, "--input-type=module", "-e", script],
                         cwd=str(REPO_ROOT), capture_output=True, text=True)
    assert res.returncode == 0, res.stderr

// The wheels a player sees: the resource pack's own Molang, run frame by frame against the properties the add-on
// syncs (#56). The Molang used for the wheels is also valid JavaScript, so it is evaluated as written; how the client
// draws it is only seen in a real client (Client Input Run wheel_views).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pack = (path) => JSON.parse(readFileSync(new URL(`../../resource_packs/MonsterTruck_RP/${path}`, import.meta.url)));
const { description } = pack("entity/monster_truck.entity.json")["minecraft:client_entity"];
const { animations } = pack("animations/monster_truck.animation.json");
const { animation_controllers: controllers } = pack("animation_controllers/monster_truck.animation_controllers.json");

const molang = (source, scope) => new Function("query", "variable", "math", source)(scope.query, scope.variable, { mod: (a, b) => a % b });

// Every animation that plays while the truck moves: the ones listed under animate, and the moving state's.
function playing() {
  const names = description.scripts.animate.flatMap((name) => {
    const controller = controllers[description.animations[name]];
    return controller ? controller.states.moving.animations.filter((a) => typeof a === "string") : [name];
  });
  return names.map((name) => animations[description.animations[name]]);
}

// Roll of each wheel in degrees, positive forward, turned over `seconds` with these properties synced.
function roll(properties, { seconds = 0.1, fps = 60 } = {}) {
  const scope = {
    variable: {},
    query: { delta_time: 1 / fps, property: (id) => properties[id] ?? (id === "blake:wheels_locked" ? false : 0) },
  };
  for (const line of description.scripts.initialize ?? []) molang(line, scope);
  const frames = Math.round(seconds * fps);
  for (let i = 0; i < frames; i++) {
    for (const line of description.scripts.pre_animation ?? []) molang(line, scope);
  }
  return Object.fromEntries(["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"].map((bone) => {
    const rotation = playing().map((animation) => animation.bones?.[bone]?.rotation).find(Boolean);
    // Keyframes run on the animation's own clock, whatever the truck does.
    const x = Array.isArray(rotation) ? molang(`return ${rotation[0]}`, scope) : rotation["1.0"][0] * seconds;
    return [bone, Math.round(x)];
  }));
}
const all = (degrees) => ({ wheel_fl: degrees, wheel_fr: degrees, wheel_rl: degrees, wheel_rr: degrees });

test("the wheels roll forward when the truck drives forward and backward when it reverses", () => {
  // 10 degrees a tick for 0.1 s (2 ticks).
  assert.deepEqual(roll({ "blake:wheel_speed": 10 }), all(20));
  assert.deepEqual(roll({ "blake:wheel_speed": -10 }), all(-20));
});

test("the wheels turn twice as fast at twice the speed, at any frame rate, and rest when the truck rests", () => {
  for (const fps of [30, 60, 120]) assert.deepEqual(roll({ "blake:wheel_speed": 20 }, { fps }), all(40), `${fps} fps`);
  assert.deepEqual(roll({ "blake:wheel_speed": 0 }), all(0));
});

test("with the rear wheels locked only the front ones roll", () => {
  assert.deepEqual(roll({ "blake:wheel_speed": 20, "blake:wheels_locked": true }),
    { wheel_fl: 40, wheel_fr: 40, wheel_rl: 0, wheel_rr: 0 });
});

test("the driving and idle sounds still start with their controller states", () => {
  const { idle, moving } = controllers[description.animations.drive_controller].states;
  const sounds = (state) => state.animations.filter((a) => typeof a === "string")
    .flatMap((name) => Object.values(animations[description.animations[name]].sound_effects ?? {}).map((s) => s.effect));
  assert.deepEqual(sounds(moving), ["engine_drive"]);
  assert.deepEqual(sounds(idle), ["engine_idle"]);
  assert.deepEqual(idle.transitions, [{ moving: "query.modified_move_speed > 0.01" }]);
  assert.deepEqual(moving.transitions, [{ idle: "query.modified_move_speed <= 0.01" }]);
});

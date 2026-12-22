import { system } from "@minecraft/server";
import { driverInput } from "../main.js";
import { DURABILITY, DURABILITY_PROPERTY } from "../durability.js";

// Shared Scenario World helpers. The arena is a strip of the flat starter world
// (bedrock -64, dirt -63..-62, grass -61) extending +Z (yaw 0) from the origin.

export const wait = ticks => new Promise(resolve => system.runTimeout(resolve, ticks));

export function fill(dimension, from, to, block) {
  const a = [from.x, from.y, from.z].map(Math.floor).join(" ");
  const b = [to.x, to.y, to.z].map(Math.floor).join(" ");
  dimension.runCommand(`fill ${a} ${b} ${block}`);
}

// Restore the arena to flat ground and remove everything but players. Every fill ends inside the ticking
// area (z + 79): one that reaches past it changes nothing at all while the driver is parked, and an ice floor
// outlived the reset that way (run d71d3d74).
export function resetArena(dimension, origin) {
  const x = Math.floor(origin.x);
  const z = Math.floor(origin.z);
  fill(dimension, { x: x - 12, y: -60, z: z - 6 }, { x: x + 12, y: -40, z: z + 40 }, "air");
  fill(dimension, { x: x - 12, y: -60, z: z + 41 }, { x: x + 12, y: -40, z: z + 79 }, "air");
  fill(dimension, { x: x - 12, y: -63, z: z - 6 }, { x: x + 12, y: -62, z: z + 79 }, "dirt");
  fill(dimension, { x: x - 12, y: -61, z: z - 6 }, { x: x + 12, y: -61, z: z + 79 }, "grass_block");
  for (const entity of dimension.getEntities({ location: origin, maxDistance: 120 })) {
    if (entity.typeId !== "minecraft:player") entity.remove();
  }
}

// Where a player is parked: clear of every arena build so fills never entomb it.
export const parkSpot = origin => ({ x: origin.x - 10, y: -60, z: origin.z - 4 });

export function park(player, origin) {
  player.teleport(parkSpot(origin));
}

export function spawnTruck(dimension, run, location, yaw = 0) {
  const truck = dimension.spawnEntity(run.entity_id, location);
  truck.setRotation({ x: 0, y: yaw });
  return truck;
}

export function riders(truck) {
  return truck.getComponent("minecraft:rideable").getRiders();
}

// Seat a simulated player through real interaction and verify the seat it took. from is where
// the player stands to interact (default: 2 blocks beside the truck, e.g. a pier over liquid).
export async function board(player, truck, seat, from) {
  const at = truck.location;
  player.teleport(from ?? { x: at.x - 2, y: at.y, z: at.z });
  await wait(4);
  player.interactWithEntity(truck);
  await wait(6);
  const seated = riders(truck);
  if (seated[seat]?.id !== player.id) {
    throw new Error(`${player.name} did not take seat ${seat}: riders=${seated.map(r => r?.name).join(",")}`);
  }
}

// Hold driver input for the given ticks; onTick(tick) may return true to stop early.
// forward/strafe follow the movement vector (strafe +1 is A, left); handbrake is the held Jump
// button. A Simulated Driver's inputInfo never reports either, so they are supplied through the
// add-on's driverInput seam for this driver only (ADR-0016).
export async function drive(driver, ticks, { forward = 1, strafe = 0, handbrake = false, onTick } = {}) {
  const { movement, handbrake: brake } = driverInput;
  driverInput.movement = player => (player.id === driver.id ? { x: strafe, y: forward } : movement(player));
  driverInput.handbrake = player => (player.id === driver.id ? handbrake : brake(player));
  try {
    for (let tick = 0; tick < ticks; tick++) {
      await wait(1);
      if (onTick && onTick(tick)) break;
    }
  } finally {
    driverInput.movement = movement;
    driverInput.handbrake = brake;
  }
}

// Hold one player's movement vector ({ x: strafe, y: forward }) for the given ticks, through the
// driverInput seam, whatever seat that player is in.
export async function holdMovement(player, vector, ticks) {
  const { movement } = driverInput;
  driverInput.movement = rider => (rider.id === player.id ? vector : movement(rider));
  try {
    await wait(ticks);
  } finally {
    driverInput.movement = movement;
  }
}

// A truck's health here is its Durability (ADR-0020); its minecraft:health is only the heart gauge.
export function health(entity) {
  if (entity.typeId === "blake:monster_truck") return entity.getDynamicProperty(DURABILITY_PROPERTY) ?? DURABILITY;
  return entity.getComponent("minecraft:health").currentValue;
}

export function horizontal(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

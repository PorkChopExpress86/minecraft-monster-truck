import { HudVisibility, system, world } from "@minecraft/server";

// Client Input Run probe (ADR-0019). The run reads the real client's world over a WebSocket, where
// querytarget gives positions and facing but not who rides what, so each tick this publishes the player's
// seat to scoreboard fake players the run can query:
//   riding   - 0 when the player is not riding a truck, else the seat index + 1
//   lost     - ticks the player has spent out of a truck since the run last set it to 0
//   sneaking - 1 while the game reports the player sneaking (the Sneak key reached it)
//   look     - the player's yaw in whole degrees, as scripts see it
//   sneak_button - 1 while inputInfo reports the Sneak button pressed
//   jump     - 1 while inputInfo reports the Jump button pressed (Space, the handbrake)
//   grounded - ticks since the truck the player rides, or last rode, came down on the ground; -1 while it is off it
//   wheel_speed, wheels_locked - that truck's blake:wheel_speed and blake:wheels_locked, as the client is sent them
export const OBJECTIVE = "mt_probe";

// 1 while inputInfo reports the button pressed, 0 while not, -1 when inputInfo cannot be read.
function buttonScore(player, button) {
  try {
    return player.inputInfo.getButtonState(button) === "Pressed" ? 1 : 0;
  } catch {
    return -1;
  }
}

export function startClientProbe(run) {
  const objective = world.scoreboard.getObjective(OBJECTIVE) ?? world.scoreboard.addObjective(OBJECTIVE);
  objective.setScore("riding", 0);
  objective.setScore("lost", 0);
  objective.setScore("grounded", -1);
  // The run types /connect into chat, which a hidden HUD never shows; the HUD is saved with the player, so
  // whatever an earlier session left (run 7a9d8872 found it hidden) is reset on every join.
  world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
    if (initialSpawn) player.onScreenDisplay.setHudVisibility(HudVisibility.Reset);
  });
  let truck;     // the truck the player rides or last rode
  let touchdown; // the tick it came down on the ground, undefined while it is off it
  system.runInterval(() => {
    const player = world.getAllPlayers()[0];
    if (!player) return;
    let seat = 0;
    try {
      const vehicle = player.getComponent("minecraft:riding")?.entityRidingOn;
      if (vehicle?.typeId === run.entity_id) {
        truck = vehicle;
        seat = vehicle.getComponent("minecraft:rideable").getRiders().findIndex(rider => rider?.id === player.id) + 1;
      }
    } catch {}
    try {
      touchdown = truck.isOnGround ? touchdown ?? system.currentTick : undefined;
    } catch {
      touchdown = undefined;
    }
    objective.setScore("grounded", touchdown === undefined ? -1 : system.currentTick - touchdown);
    try {
      objective.setScore("wheel_speed", truck.getProperty("blake:wheel_speed"));
      objective.setScore("wheels_locked", truck.getProperty("blake:wheels_locked") ? 1 : 0);
    } catch {}
    objective.setScore("riding", seat);
    if (seat === 0) objective.addScore("lost", 1);
    objective.setScore("sneaking", player.isSneaking ? 1 : 0);
    objective.setScore("look", Math.round(player.getRotation().y));
    objective.setScore("sneak_button", buttonScore(player, "Sneak"));
    objective.setScore("jump", buttonScore(player, "Jump"));
  }, 1);
}

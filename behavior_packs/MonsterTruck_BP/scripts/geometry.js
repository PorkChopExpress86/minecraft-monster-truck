// Truck dimensions and angle limits shared by the add-on scripts. Values that also live in
// the entity JSON, vehicle.config.json, or the resource-pack animations are checked against
// them by tests/test_geometry_sync.py. Lengths are blocks, angles degrees.

// Body footprint used for Tire Trample contact (collision_box width, nose-to-tail length).
export const TRUCK_WIDTH = 2.25;
export const TRUCK_LENGTH = 3.6;
// Height of the collision box: nothing solid is lower than this over the space the truck stands in.
export const TRUCK_HEIGHT = 1.95;
// How far outside the footprint a mob still counts as under the tires.
export const CONTACT_PERIMETER = 1.6;

// Dynamic Incline Pitch samples the ground under the front and rear axles.
export const PITCH_AXLE_SPAN = 2.25;
export const AXLE_OFFSET = PITCH_AXLE_SPAN / 2;

// Wheelbase of the driving bicycle model; sets the turning radius. Distinct from
// PITCH_AXLE_SPAN on purpose: it was tuned for steering feel, not measured off the model.
export const DRIVING_WHEELBASE = 3.0;

// Synced entity property ranges: blake:steer_angle and blake:pitch_angle.
export const MAX_STEER_DEGREES = 26;
export const MAX_PITCH_DEGREES = 35;
// Coordinated Four-Wheel Steering: the RP animation counter-steers the rear wheels by this
// share of the front angle (18 degrees at full lock).
export const REAR_STEER_RATIO = 18.0 / 26.0;

// Tire radius of the model: a wheel turns once in 4.9 blocks.
export const WHEEL_RADIUS = 0.78125;
export const WHEEL_DEGREES_PER_BLOCK = 180 / (Math.PI * WHEEL_RADIUS);
// blake:wheel_speed range, degrees per tick (reached at 0.49 blocks/tick). The treads repeat every 30 degrees, so a
// wheel turning more than 15 a frame, or 45 a tick at 60 frames per second, would look as if it turned backward.
export const MAX_WHEEL_SPEED = 36;

// monster_truck.entity.json minecraft:friction_modifier; the engine multiplies ground
// friction by it (docs/agents/bedrock-physics.md).
export const FRICTION_MODIFIER = 1.15;

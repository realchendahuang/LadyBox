export interface GuestCapabilityStatus {
  guest_system?: string;
  guest_capabilities?: {
    available?: Record<string, boolean>;
  } | null;
}

// Local workbenches can install or repair components that are not ready yet.
// The headless Windows server only implements the features it advertises.
export function guestCapability(
  status: GuestCapabilityStatus | null | undefined,
  name: string,
): boolean {
  return (
    status?.guest_system !== "windows-remote" ||
    status.guest_capabilities?.available?.[name] === true
  );
}

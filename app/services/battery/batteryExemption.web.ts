/** Web and desktop build of batteryExemption.ts: there is no Android battery optimisation to ask about. */

export async function isBatteryRestricted(): Promise<boolean | undefined> {
    return undefined;
}

export async function openBatteryExemption(): Promise<void> {}

export async function offerBatteryExemptionOnce(): Promise<void> {}

/**
 * Whether to ask the user, once, to set Shuffull's battery use to Unrestricted (ShuffullApp#242,
 * services/battery/batteryExemption). Only while Android is known to be optimising it: an unknown state (an old
 * Android, a failed read) is not a reason to put up a dialog.
 */
export function shouldOfferBatteryExemption(input: { offered: boolean; restricted: boolean | undefined }): boolean {
    return !input.offered && input.restricted === true;
}

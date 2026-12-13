import { describe, expect, it } from "vitest";
import { shouldOfferBatteryExemption } from "@/app/tools/batteryExemption";

// ShuffullApp#242: a new install starts battery-optimised, which can stop the music between songs with the screen off.
describe("shouldOfferBatteryExemption", () => {
    it("asks while Android is optimising Shuffull", () => {
        expect(shouldOfferBatteryExemption({ offered: false, restricted: true })).toBe(true);
    });

    it("asks only once", () => {
        expect(shouldOfferBatteryExemption({ offered: true, restricted: true })).toBe(false);
    });

    it("doesn't ask once the app is already unrestricted, or when the state can't be read", () => {
        expect(shouldOfferBatteryExemption({ offered: false, restricted: false })).toBe(false);
        expect(shouldOfferBatteryExemption({ offered: false, restricted: undefined })).toBe(false);
    });
});

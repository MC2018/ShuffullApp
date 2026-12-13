import { useEffect } from "react";
import { Platform } from "react-native";
import { offerBatteryExemptionOnce } from "@/app/services/battery/batteryExemption";
import { log } from "@/app/tools/log";

/** Renders nothing. After login on Android, asks once to set battery use to Unrestricted (ShuffullApp#242). */
export default function BatteryExemptionPrompt() {
    useEffect(() => {
        if (Platform.OS !== "android") {
            return;
        }
        offerBatteryExemptionOnce().catch(e => log.warn("battery", "could not offer the battery exemption", e));
    }, []);

    return null;
}

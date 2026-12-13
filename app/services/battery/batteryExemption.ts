import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Application from "expo-application";
import * as Battery from "expo-battery";
import * as IntentLauncher from "expo-intent-launcher";
import { STORAGE_KEYS } from "../../constants/storageKeys";
import { showAlert } from "../../tools/dialog";
import { shouldOfferBatteryExemption } from "../../tools/batteryExemption";
import { log } from "../../tools/log";

/**
 * Android's battery optimisation for Shuffull (ShuffullApp#242). Left on, which is the default for every new install,
 * Android (and Samsung's battery saver even more) may put the phone to sleep between two songs with the screen off,
 * and the music stops. "Unrestricted" lets the app finish moving on to the next song. The web build
 * (batteryExemption.web.ts) has nothing to ask for.
 */

/** Whether Android is optimising Shuffull's battery use, or undefined when that can't be told. */
export async function isBatteryRestricted(): Promise<boolean | undefined> {
    try {
        return await Battery.isBatteryOptimizationEnabledAsync();
    } catch (e) {
        log.warn("battery", "could not read the battery optimisation state", e);
        return undefined;
    }
}

/**
 * Asks Android to let Shuffull run unrestricted: the system's own Allow/Deny dialog for this app. Some phones don't
 * offer that dialog; they get the list of apps instead, where the user picks Shuffull.
 */
export async function openBatteryExemption(): Promise<void> {
    try {
        await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, {
            data: `package:${Application.applicationId}`,
        });
    } catch (e) {
        log.warn("battery", "the exemption dialog didn't open; opening the app list instead", e);
        try {
            await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
        } catch (e2) {
            log.warn("battery", "could not open the battery settings", e2);
        }
    }
}

/**
 * Asks once per install, after login, while Shuffull is still optimised. Remembered as soon as it is shown, whatever
 * the answer: Settings > Background playback is where to change it later.
 */
export async function offerBatteryExemptionOnce(): Promise<void> {
    const offered = (await AsyncStorage.getItem(STORAGE_KEYS.BATTERY_EXEMPTION_OFFERED)) != null;
    if (!shouldOfferBatteryExemption({ offered, restricted: offered ? undefined : await isBatteryRestricted() })) {
        return;
    }

    await AsyncStorage.setItem(STORAGE_KEYS.BATTERY_EXEMPTION_OFFERED, "1");
    showAlert(
        "Keep the music going",
        "With the screen off, Android can put Shuffull to sleep between songs, and the music stops. "
        + "Set its battery use to Unrestricted so the next song always starts.",
        [
            { text: "Not now", style: "cancel" },
            { text: "Allow", onPress: () => void openBatteryExemption() },
        ],
    );
}

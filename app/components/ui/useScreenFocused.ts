import { useContext, useEffect, useState } from "react";
import { NavigationContext } from "@react-navigation/native";

// Whether the enclosing screen is the focused one. Outside any navigator it counts as focused, so the
// component also works where useIsFocused would throw.
export function useScreenFocused(): boolean {
    const navigation = useContext(NavigationContext);
    const [focused, setFocused] = useState(() => navigation?.isFocused() ?? true);
    useEffect(() => {
        if (!navigation) {
            return;
        }
        setFocused(navigation.isFocused());
        const offFocus = navigation.addListener("focus", () => setFocused(true));
        const offBlur = navigation.addListener("blur", () => setFocused(false));
        return () => {
            offFocus();
            offBlur();
        };
    }, [navigation]);
    return focused;
}

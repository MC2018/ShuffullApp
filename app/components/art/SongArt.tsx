import { useEffect, useState } from "react";
import { StyleProp, ViewStyle } from "react-native";
import { AlbumArt } from "@/app/components/ui";
import { forgetAlbumArt, useAlbumArt } from "./useAlbumArt";

interface Props {
    fileHash: string;
    size: number;
    radius?: number;
    style?: StyleProp<ViewStyle>;
}

/** A song's album art by file hash, showing the default cover until it loads or when it can't. */
export default function SongArt({ fileHash, size, radius, style }: Props) {
    const source = useAlbumArt(fileHash);
    const [broken, setBroken] = useState(false);
    useEffect(() => setBroken(false), [source?.uri]);
    return (
        <AlbumArt
            source={broken ? undefined : source}
            size={size}
            radius={radius}
            style={style}
            onError={() => {
                setBroken(true);
                forgetAlbumArt(fileHash);
            }}
        />
    );
}

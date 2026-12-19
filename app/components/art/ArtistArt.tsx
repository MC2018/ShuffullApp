import { View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "@/app/theme";
import SongArt from "./SongArt";

interface Props {
    /** Album-art file hashes from the artist's songs, best first (LibraryArtist.coverHashes). */
    coverHashes: string[];
    size: number;
}

// An artist's picture until real artist photos exist (shuffull-workspace#183): a round 2×2 mosaic of four of their album
// covers, one cover when they have fewer than four songs, or a person icon when they have none.
export default function ArtistArt({ coverHashes, size }: Props) {
    const theme = useTheme();
    const frame = {
        width: size,
        height: size,
        borderRadius: size / 2,
        overflow: "hidden" as const,
        backgroundColor: theme.color.surfaceAlt,
        alignItems: "center" as const,
        justifyContent: "center" as const,
    };
    if (coverHashes.length === 0) {
        return (
            <View style={frame}>
                <Ionicons name="person" size={size * 0.45} color={theme.color.textMuted} />
            </View>
        );
    }
    if (coverHashes.length < 4) {
        return (
            <View style={frame}>
                <SongArt fileHash={coverHashes[0]} size={size} radius={0} />
            </View>
        );
    }
    const tile = size / 2;
    return (
        <View style={[frame, { flexDirection: "row", flexWrap: "wrap" }]}>
            {coverHashes.slice(0, 4).map((hash) => (
                <SongArt key={hash} fileHash={hash} size={tile} radius={0} />
            ))}
        </View>
    );
}

// This file is required for Expo/React Native SQLite migrations - https://orm.drizzle.team/quick-sqlite/expo

import journal from './meta/_journal.json';
import m0000 from './0000_init.sql';
import m0001 from './0001_mimic_current_db.sql';
import m0002 from './0002_remove_host_address.sql';
import m0003 from './0003_remove_user_song.sql';
import m0004 from './0004_readd_user_song.sql';
import m0005 from './0005_song_normal_name_index.sql';
import m0006 from './0006_reset_tables.sql';
import m0007 from './0007_add_notnull_req.sql';
import m0008 from './0008_add_request.sql';
import m0009 from './0009_reset_request.sql';
import m0010 from './0010_readd_request.sql';
import m0011 from './0011_add_download_manager.sql';
import m0012 from './0012_split_file_name.sql';
import m0013 from './0013_remove_current_playlist_id.sql';
import m0014 from './0014_create_downloaded_song.sql';
import m0015 from './0015_remove_current_song_id.sql';
import m0016 from './0016_add_genre_jam.sql';
import m0017 from './0017_add_tag_type.sql';
import m0018 from './0018_soft_reset_tables.sql';
import m0019 from './0019_readd_tables_with_string_ids.sql';
import m0020 from './0020_add_song_lyrics_bpm.sql';
import m0021 from './0021_drop_song_lyrics_offset.sql';
import m0022 from './0022_add_like_status.sql';
import m0023 from './0023_add_energy_mood.sql';
import m0024 from './0024_add_energy_max.sql';
import m0025 from './0025_add_curator_and_request_payload.sql';
import m0026 from './0026_add_exploratory_flags.sql';
import m0027 from './0027_add_request_playlist_id.sql';
import m0028 from './0028_cheerful_cassandra_nova.sql';
import m0029 from './0029_overjoyed_betty_ross.sql';
import m0030 from './0030_add_dead_letter_requests.sql';
import m0031 from './0031_rename_energy_to_heaviness.sql';
import m0032 from './0032_add_listens.sql';
import m0033 from './0033_add_hook_start_percent.sql';
import m0034 from './0034_add_listen_stats.sql';
import m0035 from './0035_genre_jam_user.sql';
import m0036 from './0036_song_duplicate_reports.sql';
import m0037 from './0037_add_play_next_intents.sql';
import m0038 from './0038_add_listen_device_id.sql';
import m0039 from './0039_auto_downloads.sql';
import m0040 from './0040_device_auto_download_settings.sql';
import m0041 from './0041_jam_languages_only.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003,
m0004,
m0005,
m0006,
m0007,
m0008,
m0009,
m0010,
m0011,
m0012,
m0013,
m0014,
m0015,
m0016,
m0017,
m0018,
m0019,
m0020,
m0021,
m0022,
m0023,
m0024,
m0025,
m0026,
m0027,
m0028,
m0029,
m0030,
m0031,
m0032,
m0033,
m0034,
m0035,
m0036,
m0037,
m0038,
m0039,
m0040,
m0041
    }
  }
  
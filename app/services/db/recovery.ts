import { getTableColumns, sql } from "drizzle-orm";
import { GenericDb } from "./GenericDb";
import { Request } from "./models";
import { namedRows } from "./queries/_rawRow";
import { deadLetterRow } from "./queries/request";
import { deadLetterRequestTable, requestTable } from "./schema";
import { withTransaction } from "./transaction";
import { log } from "../../tools/log";

/**
 * Opening the database, and the last-resort recovery when the on-device schema cannot be migrated: rebuild the
 * schema from scratch, but keep the tables that hold data the server does not have.
 *
 * Most of the local database is a cache of the server, and a re-sync restores it. These tables are not:
 *   requests              the outbox. A queued Keep, Like or playlist delete exists nowhere else until it is sent.
 *   dead_letter_requests  the only record that queued work did not happen.
 *   listens               a listen left open by a run that died, which the next start closes into the outbox.
 *   play_next_intents     "play this next" on a song request or a library song, until it plays (ShuffullApp#108, #25).
 *   song_duplicate_reports  the user's duplicate reports (ShuffullApp#219). An unsent one hides its song and exists
 *                         nowhere else: its outbox row survives, but the pull can't restore a report the server
 *                         hasn't heard, so without its row the song would play again until the POST lands.
 *   auto_download_settings  this device's auto-download rules (ShuffullApp#225). Local only: the server never has them.
 *                         One row per device since ShuffullApp#226; a table rescued from before then holds one per
 *                         account, and the newest of those is restored (SINGLE_ROW_TABLES).
 *   auto_download_blocks  songs the user cancelled by hand, which the rules must not download again (ShuffullApp#226).
 * Deleting the database file used to take the first two with it, and the genre jams (ShuffullApp#92). Genre jams sync
 * now (ShuffullApp#214): the server holds every sent one and the outbox every unsent one, so a rebuild drops them and
 * the next sync brings them back.
 *
 * The rows never leave the file. In ONE transaction the preserved tables are renamed to `__rescued_<ts>__<table>`
 * and everything else is dropped; the emptied file is then migrated, and `restoreRescuedTables` moves the rows into
 * the new tables. A crash at any point leaves them on disk: the rename either happened or didn't, and the restore
 * runs on every start, so it picks up where it stopped. An outbox row the new schema refuses is dead-lettered with
 * the reason, like any other request that can't be sent; anything else it refuses stays in its rescue table.
 *
 * Rows copy RAW, column by column, rather than through the Drizzle schema, because the rescued table is on an
 * older schema than the code. Only columns both sides have are copied; a column the new table added takes its default.
 * A preserved table whose column a migration renames needs that rename mapped here, or its values are dropped.
 */
const PRESERVED_TABLES = [
    "requests", "dead_letter_requests", "listens", "play_next_intents", "song_duplicate_reports", "auto_download_settings",
    "auto_download_blocks",
];
// Tables that hold one row, by their key column and its one value. Every rescued row is written under that key, since
// an older row may lack it (auto_download_settings was one row per account before ShuffullApp#226): the newest row is
// restored, the same fallback migration 0040 uses, and the rest are dropped rather than refused on every start.
const SINGLE_ROW_TABLES = new Map<string, { column: string; value: number }>([["auto_download_settings", { column: "id", value: 1 }]]);
// The rescued row's rowid, under a name no table uses. A bare `rowid` in a table keyed INTEGER PRIMARY KEY comes back
// named after that key (`id`), and the row could then not be found to delete.
const RESCUE_ROWID = "__rescue_rowid";
const RESCUE_PREFIX = "__rescued_";

export interface RescueRestore {
    restored: number;
    // Outbox rows the new schema refused, now in dead_letter_requests with the reason.
    deadLettered: number;
    // Rescue tables still holding rows (refused, or unreadable). Retried on every start.
    leftInPlace: string[];
}

async function columnsOf(db: GenericDb, table: string): Promise<string[]> {
    // A missing table has no columns.
    const rows = (await db.all(sql`SELECT name FROM pragma_table_info(${table})`)) as unknown[];
    return namedRows<{ name: string }>(rows, ["name"]).map((x) => x.name);
}

async function schemaObjects(db: GenericDb): Promise<{ type: string; name: string; tableName: string }[]> {
    // sqlite_* objects (including the automatic indexes behind PRIMARY KEY and UNIQUE) are SQLite's own.
    const rows = (await db.all(sql`SELECT type, name, tbl_name FROM sqlite_master
        WHERE type IN ('table', 'index', 'view', 'trigger') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`)) as unknown[];
    return namedRows<{ type: string; name: string; tbl_name: string }>(rows, ["type", "name", "tbl_name"])
        .map((x) => ({ type: x.type, name: x.name, tableName: x.tbl_name }));
}

const isRescue = (name: string) => name.startsWith(RESCUE_PREFIX);

// Drizzle wraps driver errors as "Failed query: <sql>"; the SQLite message is on `cause`.
function reasonOf(e: unknown): string {
    const error = e as { message?: string; cause?: { message?: string } } | undefined;
    return error?.cause?.message ?? error?.message ?? String(e);
}

/** Renames the preserved tables out of the way and drops everything else, atomically. */
async function setAside(db: GenericDb): Promise<void> {
    const stamp = Date.now();

    await withTransaction(db, async (tx) => {
        const objects = (await schemaObjects(tx)).filter((x) => !isRescue(x.tableName));

        // Triggers, views and indexes first. Index names are global in SQLite and an index follows its table
        // through a rename, so one left on a rescued table would collide with the index the migrations recreate.
        for (const type of ["trigger", "view", "index"]) {
            for (const { name } of objects.filter((x) => x.type == type)) {
                await tx.run(sql`DROP ${sql.raw(type.toUpperCase())} IF EXISTS ${sql.identifier(name)}`);
            }
        }
        for (const { name } of objects.filter((x) => x.type == "table")) {
            if (PRESERVED_TABLES.includes(name)) {
                await tx.run(sql`ALTER TABLE ${sql.identifier(name)} RENAME TO ${sql.identifier(`${RESCUE_PREFIX}${stamp}__${name}`)}`);
            } else {
                await tx.run(sql`DROP TABLE IF EXISTS ${sql.identifier(name)}`);
            }
        }
    });
}

// A rescued outbox row (raw column values, plus its rowid as RESCUE_ROWID) back in the shape the request queries take. Columns the
// current schema no longer has are kept under their old names, so the dead letter holds everything the row did.
function toRequest(row: Record<string, unknown>): Request {
    const request: Record<string, unknown> = {};
    const known = new Set<string>([RESCUE_ROWID]);
    for (const [key, column] of Object.entries(getTableColumns(requestTable))) {
        const raw = row[column.name];
        request[key] = raw == null ? null : column.mapFromDriverValue(raw);
        known.add(column.name);
    }
    for (const [name, raw] of Object.entries(row)) {
        if (!known.has(name)) {
            request[name] = raw;
        }
    }
    // Shaped like a Request by the loop above; the extra old columns ride along in the dead letter's JSON.
    return request as unknown as Request;
}

/**
 * Moves rows out of any rescue tables into the live tables of the same name, deleting each rescued row in the
 * same transaction that writes it, and dropping a rescue table once it is empty. Runs on every start; with no
 * rescue tables it is one query. Never throws: what it cannot restore stays where it is, and is logged.
 */
export async function restoreRescuedTables(db: GenericDb): Promise<RescueRestore> {
    const result: RescueRestore = { restored: 0, deadLettered: 0, leftInPlace: [] };

    let rescues: string[];
    try {
        rescues = (await schemaObjects(db)).filter((x) => x.type == "table" && isRescue(x.name)).map((x) => x.name).sort();
    } catch (e) {
        log.error("db", "Could not look for rescued tables.", e);
        return result;
    }

    for (const rescue of rescues) {
        const target = rescue.slice(rescue.lastIndexOf("__") + 2);
        let restored = 0;
        let deadLettered = 0;
        let refused = 0;
        let failure: unknown;

        try {
            // Every column, so a dead-lettered request keeps the ones the new table no longer has (toRequest).
            const columns = await columnsOf(db, rescue);
            const live = new Set(await columnsOf(db, target));
            const shared = columns.filter((c) => live.has(c));
            if (shared.length == 0) {
                throw new Error(`there is no ${target} table to restore into`);
            }

            const single = SINGLE_ROW_TABLES.get(target);
            const select = sql`SELECT rowid AS ${sql.identifier(RESCUE_ROWID)}, ${sql.join(columns.map((c) => sql.identifier(c)), sql`, `)}
                FROM ${sql.identifier(rescue)}${single ? sql` ORDER BY rowid DESC` : sql``}`;
            const rows = namedRows<Record<string, unknown>>((await db.all(select)) as unknown[], [RESCUE_ROWID, ...columns]);
            // The key goes in as the table's one value, whether or not the rescued table had it.
            const insertColumns = single ? [...shared.filter((c) => c != single.column), single.column] : shared;
            const valueOf = (row: Record<string, unknown>, column: string) => (single?.column == column ? single.value : row[column]);

            await withTransaction(db, async (tx) => {
                const deleteRescued = (row: Record<string, unknown>) =>
                    tx.run(sql`DELETE FROM ${sql.identifier(rescue)} WHERE rowid = ${row[RESCUE_ROWID]}`);

                for (const row of rows) {
                    let rowError: unknown;
                    // A savepoint per row: one the new schema refuses is rolled back alone.
                    await tx.run(sql`SAVEPOINT restore_row`);
                    try {
                        await tx.run(sql`INSERT INTO ${sql.identifier(target)} (${sql.join(
                            insertColumns.map((c) => sql.identifier(c)),
                            sql`, `,
                        )}) VALUES (${sql.join(
                            insertColumns.map((c) => sql`${valueOf(row, c)}`),
                            sql`, `,
                        )})${single ? sql` ON CONFLICT DO NOTHING` : sql``}`);
                        await deleteRescued(row);
                        await tx.run(sql`RELEASE restore_row`);
                        restored++;
                        continue;
                    } catch (e) {
                        await tx.run(sql`ROLLBACK TO restore_row`);
                        rowError = e;
                        failure ??= e;
                    }

                    // An outbox row that can't go back into the outbox is a request that can't be sent: dead-letter
                    // it with the reason, where the playlist-delete hold and anyone reading the device can see it.
                    if (target == "requests") {
                        try {
                            const reason = `Could not be restored after a database rebuild: ${reasonOf(rowError)}`;
                            // Not deadLetterRequests(): it also deletes the outbox row with this id, which here may be a
                            // different, live request (the clash that refused this one). And a plain insert, so a row
                            // already dead-lettered under this id makes this one stay rescued rather than vanish.
                            await tx.insert(deadLetterRequestTable).values(deadLetterRow(toRequest(row), reason, new Date()));
                            await deleteRescued(row);
                            await tx.run(sql`RELEASE restore_row`);
                            deadLettered++;
                            continue;
                        } catch (e) {
                            await tx.run(sql`ROLLBACK TO restore_row`);
                            log.error("db", `${rescue}: could not dead-letter ${String(row.request_id)}; it stays rescued.`, e);
                        }
                    }

                    await tx.run(sql`RELEASE restore_row`);
                    refused++;
                }

                if (refused == 0) {
                    await tx.run(sql`DROP TABLE ${sql.identifier(rescue)}`);
                }
            });
        } catch (e) {
            // Rolled back: nothing committed for this table, and all of it is still rescued.
            result.leftInPlace.push(rescue);
            log.error("db", `${rescue} could not be restored; kept in place and retried on every start.`, e);
            continue;
        }

        result.restored += restored;
        result.deadLettered += deadLettered;
        if (deadLettered > 0) {
            log.error("db", `${rescue}: ${deadLettered} request(s) the rebuilt schema refused were dead-lettered.`, failure);
        }
        if (refused > 0) {
            result.leftInPlace.push(rescue);
            log.error("db", `${rescue}: ${refused} row(s) could not be restored; kept in place and retried on every start.`, failure);
        }
    }

    if (result.restored > 0) {
        log.warn("db", `Restored ${result.restored} preserved row(s) into the rebuilt database.`);
    }
    return result;
}

/**
 * Rebuilds a database whose migration failed, keeping the preserved tables (see the top of this file).
 *
 * `deleteFile` is the fallback for a file too damaged to rename tables in: it deletes and reopens the database, and
 * what was in the preserved tables is then lost. That is the only path that loses them, and it says so in the log.
 */
export async function rebuildKeepingLocalData<T extends GenericDb>(
    current: T,
    migrate: (db: T) => Promise<unknown>,
    deleteFile: () => T | Promise<T>,
): Promise<T> {
    let db = current;
    try {
        await setAside(db);
    } catch (e) {
        log.error("db", "Could not set the outbox aside in the damaged database; deleting it. Its outbox, dead letters, open listens, play-next intents and duplicate reports are lost.", e);
        db = await deleteFile();
    }

    await migrate(db);
    await restoreRescuedTables(db);
    return db;
}

/**
 * What both DbProviders do on start: migrate, finish any rebuild a crash interrupted, and fall back to the rebuild
 * when migrating fails. Returns the handle to use, which is a new one only if the file had to be deleted. Throws
 * only if the rebuilt database cannot be migrated either.
 */
export async function prepareDatabase<T extends GenericDb>(
    db: T,
    migrate: (db: T) => Promise<unknown>,
    deleteFile: () => T | Promise<T>,
): Promise<T> {
    try {
        await migrate(db);
    } catch (e) {
        log.warn("db", "Migrations failed; rebuilding the database.", e);
        return rebuildKeepingLocalData(db, migrate, deleteFile);
    }

    // With nothing rescued this is one query.
    await restoreRescuedTables(db);
    return db;
}

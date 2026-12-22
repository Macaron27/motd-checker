const { test } = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2");
const mysqlPromise = require("mysql2/promise");

const AUTOCOMMIT = 2, NO_BACKSLASH_ESCAPES = 512; // MySQL server status flags

// CVE-2026-139877: with this SQL mode, \' does not escape a quote, only '' does.
// Uses the real driver (motdChecker.test.js stubs it) against a fake server that records the SQL.
test("server names can't break out of the query under NO_BACKSLASH_ESCAPES", async (t) => {
    const received = [];
    const server = mysql.createServer();
    server.on("connection", (conn) => {
        const statusFlags = AUTOCOMMIT | NO_BACKSLASH_ESCAPES;
        conn.on("error", () => {});
        conn.on("query", (sql) => {
            received.push(sql);
            conn.writeError({ code: 1064, message: "recorded" });
        });
        conn.serverHandshake({
            protocolVersion: 10,
            serverVersion: "8.4.0",
            connectionId: 1,
            statusFlags,
            characterSet: 45,
            capabilityFlags: 0xffffff ^ 0x800 ^ 0x20, // no TLS, no compression
            authCallback: (_, done) => {
                // Like a real server, report the SQL mode in the OK packet too
                const writeOk = conn.writeOk;
                conn.writeOk = () => writeOk.call(conn, { affectedRows: 0, serverStatus: statusFlags });
                done(null);
                conn.writeOk = writeOk;
            }
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

    // The app has no DB port setting: point its pool at the fake server
    const { createPool } = mysqlPromise;
    let pool;
    t.mock.method(mysqlPromise, "createPool", (options) =>
        pool = createPool({ ...options, host: "127.0.0.1", port: server._server.address().port }));
    t.after(async () => {
        await pool.end();
        server.close();
    });

    const { checkServerByName } = require("../services/motdChecker")({ database: {}, refresh: {} });
    await assert.rejects(checkServerByName("x' OR 1=1 -- "), /recorded/);

    assert.deepEqual(received, [
        "SELECT systemname, ip, port FROM servermanager_servers WHERE systemname = 'x'' OR 1=1 -- '"
    ]);
});

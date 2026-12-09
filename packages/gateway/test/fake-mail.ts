import net from "node:net";
import type { AddressInfo } from "node:net";

/**
 * Minimal IMAP4rev1 and SMTP servers on 127.0.0.1 (random port), just enough for imapflow and nodemailer: they let
 * the tests run the real client libraries through our thin wrappers without any network.
 */

export interface FakeImapMessage {
  uid: number;
  source: Buffer;
  seen?: boolean;
  /** Reported RFC822.SIZE (defaults to the source length): lets a test announce a huge message without sending it. */
  size?: number;
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function closer(server: net.Server, sockets: Set<net.Socket>): () => Promise<void> {
  return () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
}

/** IMAP arguments: atoms, "quoted strings" and literals (already inlined as quoted strings by the reader). */
function args(text: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]!);
  return out;
}

function inSet(set: string, uid: number, max: number): boolean {
  return set.split(",").some((part) => {
    const [a, b] = part.split(":").map((x) => (x === "*" ? max : Number(x))) as [number, number | undefined];
    return b === undefined ? uid === a : uid >= Math.min(a, b) && uid <= Math.max(a, b);
  });
}

export async function fakeImap(opts: { user: string; pass: string; messages: FakeImapMessage[] }) {
  const messages = opts.messages.map((m) => ({ ...m, seen: m.seen ?? false }));
  const commands: string[] = [];
  const bodiesSent: number[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => undefined);
    let buf = Buffer.alloc(0);
    let current = "";
    let need = 0;
    const write = (s: string | Buffer) => sock.write(s);
    write("* OK fake IMAP ready\r\n");

    const handle = (line: string) => {
      const m = /^(\S+) (?:(UID) )?(\S+)(?: (.*))?$/i.exec(line);
      if (!m) return write("* BAD parse error\r\n");
      const [, tag, uid, rawCmd, rest = ""] = m as unknown as [string, string, string | undefined, string, string | undefined];
      const cmd = rawCmd.toUpperCase();
      commands.push(`${uid ? "UID " : ""}${cmd}`);
      const ok = (text = "done") => write(`${tag} OK ${text}\r\n`);
      const max = Math.max(0, ...messages.map((x) => x.uid));
      switch (cmd) {
        case "CAPABILITY":
          write("* CAPABILITY IMAP4rev1 NAMESPACE\r\n");
          return ok();
        case "LOGIN": {
          const [user, pass] = args(rest);
          if (user === opts.user && pass === opts.pass) return ok("logged in");
          return write(`${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n`);
        }
        case "NAMESPACE":
          write('* NAMESPACE (("" "/")) NIL NIL\r\n');
          return ok();
        case "LIST":
        case "LSUB": {
          const pattern = args(rest)[1] ?? "";
          if (pattern === "") write('* LIST (\\Noselect) "/" ""\r\n');
          else if (/^(INBOX|\*|%)$/i.test(pattern)) write(`* ${cmd} (\\HasNoChildren) "/" INBOX\r\n`);
          return ok();
        }
        case "SELECT":
        case "EXAMINE":
          write(`* FLAGS (\\Seen)\r\n* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${max + 1}] ok\r\n`);
          return ok(cmd === "SELECT" ? "[READ-WRITE] selected" : "[READ-ONLY] examined");
        case "SEARCH": {
          const unseen = /UNSEEN/i.test(rest);
          const hits = messages.filter((x) => !unseen || !x.seen).map((x) => (uid ? x.uid : messages.indexOf(x) + 1));
          write(`* SEARCH${hits.map((h) => ` ${h}`).join("")}\r\n`);
          return ok();
        }
        case "FETCH": {
          const [set = "", ...items] = rest.split(" ");
          const what = items.join(" ").toUpperCase();
          const body = /BODY(\.PEEK)?\[\]/.test(what);
          for (const [i, x] of messages.entries()) {
            if (!inSet(set, uid ? x.uid : i + 1, uid ? max : messages.length)) continue;
            const parts = [`UID ${x.uid}`];
            if (what.includes("RFC822.SIZE")) parts.push(`RFC822.SIZE ${x.size ?? x.source.length}`);
            if (what.includes("FLAGS")) parts.push(`FLAGS (${x.seen ? "\\Seen" : ""})`);
            if (body) {
              bodiesSent.push(x.uid);
              write(`* ${i + 1} FETCH (${parts.join(" ")} BODY[] {${x.source.length}}\r\n`);
              write(x.source);
              write(")\r\n");
            } else write(`* ${i + 1} FETCH (${parts.join(" ")})\r\n`);
          }
          return ok();
        }
        case "STORE": {
          const [set = "", op = "", ...flags] = args(rest);
          if (/^\+FLAGS/i.test(op) && flags.join(" ").includes("\\Seen")) {
            for (const [i, x] of messages.entries()) {
              if (!inSet(set, uid ? x.uid : i + 1, uid ? max : messages.length)) continue;
              x.seen = true;
              if (!/SILENT/i.test(op)) write(`* ${i + 1} FETCH (UID ${x.uid} FLAGS (\\Seen))\r\n`);
            }
          }
          return ok();
        }
        case "NOOP":
        case "CLOSE":
        case "UNSELECT":
          return ok();
        case "LOGOUT":
          write("* BYE see you\r\n");
          ok();
          return void sock.end();
        default:
          return write(`${tag} BAD unknown command\r\n`);
      }
    };

    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (need) {
          if (buf.length < need) return;
          current += JSON.stringify(buf.subarray(0, need).toString("utf8"));
          buf = buf.subarray(need);
          need = 0;
          continue;
        }
        const end = buf.indexOf("\r\n");
        if (end < 0) return;
        const line = buf.subarray(0, end).toString("utf8");
        buf = buf.subarray(end + 2);
        const literal = /\{(\d+)(\+?)\}$/.exec(line);
        if (literal) {
          current += line.slice(0, literal.index);
          need = Number(literal[1]);
          if (!literal[2]) write("+ go ahead\r\n");
          continue;
        }
        const full = current + line;
        current = "";
        handle(full);
      }
    });
  });
  const port = await listen(server);
  return { port, commands, bodiesSent, seen: () => messages.filter((m) => m.seen).map((m) => m.uid), close: closer(server, sockets) };
}

export interface ReceivedMail {
  from: string;
  to: string[];
  data: string;
}

export async function fakeSmtp(opts: { user: string; pass: string }) {
  const received: ReceivedMail[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => undefined);
    const write = (s: string) => sock.write(s);
    let buf = "";
    let authed = false;
    let mode: "cmd" | "data" | "plain" | "login-user" | "login-pass" = "cmd";
    let loginUser = "";
    let mail: ReceivedMail = { from: "", to: [], data: "" };
    const check = (user: string, pass: string) => {
      authed = user === opts.user && pass === opts.pass;
      write(authed ? "235 2.7.0 authenticated\r\n" : "535 5.7.8 invalid credentials\r\n");
    };
    const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");
    write("220 fake ESMTP ready\r\n");

    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let end = buf.indexOf("\r\n"); end >= 0; end = buf.indexOf("\r\n")) {
        const line = buf.slice(0, end);
        buf = buf.slice(end + 2);
        if (mode === "data") {
          if (line === ".") {
            received.push(mail);
            mail = { from: "", to: [], data: "" };
            mode = "cmd";
            write("250 2.0.0 queued\r\n");
          } else mail.data += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
          continue;
        }
        if (mode === "plain") {
          const [, user = "", pass = ""] = b64(line).split("\0");
          mode = "cmd";
          check(user, pass);
          continue;
        }
        if (mode === "login-user") {
          loginUser = b64(line);
          mode = "login-pass";
          write("334 UGFzc3dvcmQ6\r\n");
          continue;
        }
        if (mode === "login-pass") {
          mode = "cmd";
          check(loginUser, b64(line));
          continue;
        }
        const [verb = "", ...rest] = line.split(" ");
        switch (verb.toUpperCase()) {
          case "EHLO":
            write("250-fake.local\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n");
            break;
          case "HELO":
          case "NOOP":
          case "RSET":
            write("250 ok\r\n");
            break;
          case "AUTH": {
            const method = rest[0]?.toUpperCase();
            if (method === "PLAIN" && rest[1]) {
              const [, user = "", pass = ""] = b64(rest[1]).split("\0");
              check(user, pass);
            } else if (method === "PLAIN") {
              mode = "plain";
              write("334 \r\n");
            } else if (method === "LOGIN") {
              mode = "login-user";
              write("334 VXNlcm5hbWU6\r\n");
            } else write("504 unknown mechanism\r\n");
            break;
          }
          case "MAIL":
            if (!authed) {
              write("530 5.7.0 authentication required\r\n");
              break;
            }
            mail.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
            write("250 ok\r\n");
            break;
          case "RCPT":
            mail.to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
            write("250 ok\r\n");
            break;
          case "DATA":
            mode = "data";
            write("354 end with <CRLF>.<CRLF>\r\n");
            break;
          case "QUIT":
            write("221 bye\r\n");
            sock.end();
            break;
          default:
            write("502 not implemented\r\n");
        }
      }
    });
  });
  const port = await listen(server);
  return { port, received, close: closer(server, sockets) };
}

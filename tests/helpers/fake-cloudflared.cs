using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Collections.Generic;
using System.Text;
using System.Threading;

public class FakeCloudflared {
    static string GetOpt(string[] args, string name, string def) {
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == name) return args[i + 1];
        foreach (string a in args) if (a.StartsWith(name + "=")) return a.Substring(name.Length + 1);
        return def;
    }

    public static int Main(string[] args) {
        try {
            Console.OutputEncoding = Encoding.UTF8;
            string joined = string.Join(" ", args);
            if (args.Length == 0 || joined.Contains("--version")) {
                Console.WriteLine("cloudflared version 2026.99.0 (fake-test-build)");
                return 0;
            }
            // Match real cloudflared: an explicitly specified --config path MUST exist on disk,
            // otherwise cloudflared fails with `open <path>: The system cannot find the file specified.`
            string explicitCfg = GetOpt(args, "--config", "");
            if (explicitCfg != "" && !File.Exists(explicitCfg)) {
                Console.Error.WriteLine("open " + explicitCfg + ": The system cannot find the file specified.");
                Console.Error.Flush();
                return 2;
            }
            string cmdLog = Environment.GetEnvironmentVariable("FAKE_CMD_LOG") ?? "";
            if (cmdLog != "" && (Array.IndexOf(args, "create") >= 0 || (Array.IndexOf(args, "route") >= 0 && Array.IndexOf(args, "dns") >= 0))) {
                try { File.AppendAllText(cmdLog, string.Join("\u001f", args) + "\n"); } catch {}
            }
            bool isLogin = Array.IndexOf(args, "tunnel") >= 0 && Array.IndexOf(args, "login") >= 0;
            if (isLogin) {
                if (cmdLog != "") { try { File.AppendAllText(cmdLog, string.Join("\u001f", args) + "\n"); } catch {} }
                string mode = Environment.GetEnvironmentVariable("FAKE_LOGIN_MODE") ?? "ok";
                bool ignoreFlag = Environment.GetEnvironmentVariable("FAKE_IGNORE_ORIGINCERT") == "1";
                string targetCert = ignoreFlag ? "" : GetOpt(args, "--origincert", Environment.GetEnvironmentVariable("TUNNEL_ORIGIN_CERT") ?? "");
                if (targetCert == "") {
                    string home = Environment.GetEnvironmentVariable("USERPROFILE");
                    if (string.IsNullOrEmpty(home)) home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                    targetCert = Path.Combine(home, ".cloudflared", "cert.pem");
                }
                string url = Environment.GetEnvironmentVariable("FAKE_LOGIN_URL") ?? "https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Ffake-token-123";
                if (Environment.GetEnvironmentVariable("FAKE_LOGIN_EVIL_URL") == "1") url = "https://evil.example.com/steal";
                Console.WriteLine("\u001b[1mPlease open the following URL and log in with your Cloudflare account:\u001b[0m\n\n\u001b[36m" + url + "\u001b[0m\n\nLeave cloudflared running to download the cert automatically.");
                Console.Out.Flush();
                if (mode == "slow") {
                    for (int i = 0; i < 300; i++) Thread.Sleep(200);
                    return 0;
                }
                Thread.Sleep(450);
                if (mode == "fail") {
                    Console.Error.WriteLine("Login failed: context canceled by user");
                    return 1;
                }
                string dir = Path.GetDirectoryName(targetCert);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                // Real Cloudflare `cloudflared tunnel login` writes an ARGO TUNNEL TOKEN PEM block (not X.509!).
                if (Environment.GetEnvironmentVariable("FAKE_LOGIN_CORRUPT_CERT") == "1") {
                    File.WriteAllText(targetCert, "<html>502 Bad Gateway</html>", Encoding.UTF8);
                    Console.WriteLine("Wrote corrupted response");
                    return 0;
                }
                string payloadJson = "{\"zoneID\":\"fake-zone-id-0123456789abcdef\",\"apiToken\":\"fake-api-token-value-1234567890abcdef\",\"keyID\":\"key-id-0123456789abcdef\",\"secret\":\"secret-0123456789abcdef0123456789abcdef\"}";
                string b64Full = Convert.ToBase64String(Encoding.UTF8.GetBytes(payloadJson));
                var sb = new StringBuilder();
                for (int off = 0; off < b64Full.Length; off += 64) {
                    sb.Append(b64Full.Substring(off, Math.Min(64, b64Full.Length - off))).Append('\n');
                }
                string pem = "-----BEGIN ARGO TUNNEL TOKEN-----\n" + sb.ToString() + "-----END ARGO TUNNEL TOKEN-----\n";
                File.WriteAllText(targetCert, pem, new UTF8Encoding(false));
                Console.WriteLine("Successfully downloaded certificate to " + targetCert);
                return 0;
            }
            bool isRouteDns = Array.IndexOf(args, "route") >= 0 && Array.IndexOf(args, "dns") >= 0;
            bool isCreate = Array.IndexOf(args, "tunnel") >= 0 && Array.IndexOf(args, "create") >= 0;
            if (isRouteDns) {
                string origCert = GetOpt(args, "--origincert", "");
                if (origCert != "" && !File.Exists(origCert)) {
                    Console.Error.WriteLine("origin certificate not found: " + origCert);
                    return 3;
                }
                int di = Array.IndexOf(args, "dns");
                var posArgs = new List<string>();
                for (int k = di + 1; k < args.Length; k++) {
                    string a = args[k];
                    if (a == "--overwrite-dns" || a == "-f") continue;
                    if (a.StartsWith("--")) { if (k + 1 < args.Length && !args[k + 1].StartsWith("-")) k++; continue; }
                    posArgs.Add(a);
                }
                string host = posArgs.Count >= 2 ? posArgs[1] : (posArgs.Count == 1 ? posArgs[0] : "");
                string failHost = Environment.GetEnvironmentVariable("FAKE_DNS_FAIL_HOST") ?? "";
                if (failHost != "" && host == failHost) {
                    Console.Error.WriteLine("API returned error: zone certificate scope does not authorize this zone: " + host);
                    return 1;
                }
                bool force = Array.IndexOf(args, "--overwrite-dns") >= 0 || Array.IndexOf(args, "-f") >= 0;
                string existing = Environment.GetEnvironmentVariable("FAKE_DNS_EXISTING") ?? "";
                if (!force && existing != "" && (";" + existing + ";").Contains(";" + host + ";")) {
                    Console.Error.WriteLine("Failed to add route: An A, AAAA, or CNAME record with that host name already exists: " + host);
                    return 1;
                }
                Console.WriteLine("Added CNAME route: " + host + " -> tunnel");
                return 0;
            }
            if (isCreate) {
                string origCert = GetOpt(args, "--origincert", "");
                if (origCert != "" && !File.Exists(origCert)) {
                    Console.Error.WriteLine("origin certificate not found: " + origCert);
                    return 3;
                }
                int ci = Array.IndexOf(args, "create");
                string tName = "fake-tunnel";
                var skipVals = new HashSet<string>(StringComparer.Ordinal) { "--credentials-file", "--cred-file", "--output", "-o", "--origincert", "--config" };
                for (int k = ci + 1; k < args.Length; k++) {
                    string a = args[k];
                    if (a.StartsWith("--")) { if (skipVals.Contains(a) && k + 1 < args.Length) k++; continue; }
                    tName = a; break;
                }
                tName = tName.Replace(" ", "-");
                byte[] digest;
                using (var md5 = MD5.Create()) { digest = md5.ComputeHash(Encoding.UTF8.GetBytes(tName)); }
                string tid = Environment.GetEnvironmentVariable("FAKE_TUNNEL_ID") ?? new Guid(digest).ToString();
                string credFile = GetOpt(args, "--credentials-file", GetOpt(args, "--cred-file", Path.Combine(Path.GetTempPath(), tid + ".json")));
                byte[] secBytes = new byte[32];
                for (int i = 0; i < 32; i++) secBytes[i] = (byte)(i * 7 + 11);
                string b64 = Convert.ToBase64String(secBytes);
                string dir = Path.GetDirectoryName(credFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                string jsonCred = "{\n  \"AccountTag\": \"acc-local-cert-001\",\n  \"TunnelID\": \"" + tid + "\",\n  \"TunnelName\": \"" + tName + "\",\n  \"TunnelSecret\": \"" + b64 + "\"\n}\n";
                File.WriteAllText(credFile, jsonCred, Encoding.UTF8);
                // Match real cloudflared behavior on Windows: credentials.json is marked ReadOnly after creation.
                try { File.SetAttributes(credFile, File.GetAttributes(credFile) | FileAttributes.ReadOnly); } catch {}
                string safeCf = credFile.Replace("\\", "\\\\");
                Console.WriteLine("{\"id\":\"" + tid + "\",\"name\":\"" + tName + "\",\"credentials_file\":\"" + safeCf + "\"}");
                return 0;
            }
            if (joined.Contains("ingress") && joined.Contains("validate")) {
                if (Environment.GetEnvironmentVariable("FAKE_CF_VALIDATE_FAIL") == "1") {
                    Console.Error.WriteLine("fake ingress validation error");
                    return 1;
                }
                string cfg = GetOpt(args, "--config", "");
                string text = cfg != "" && File.Exists(cfg) ? File.ReadAllText(cfg) : "";
                if (text.Contains("INVALID_INGRESS")) {
                    Console.Error.WriteLine("config is invalid: INVALID_INGRESS");
                    return 1;
                }
                Console.WriteLine("Validating rules from " + cfg + " OK");
                return 0;
            }

            string metrics = GetOpt(args, "--metrics", "127.0.0.1:0");
            int port = 0;
            int colon = metrics.LastIndexOf(':');
            if (colon >= 0) int.TryParse(metrics.Substring(colon + 1), out port);
            string urlArg = GetOpt(args, "--url", "");
            string cfgPath = GetOpt(args, "--config", "");

            string ts = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ");
            Console.WriteLine(ts + " INF Starting fake cloudflared tunnel (pid=" + System.Diagnostics.Process.GetCurrentProcess().Id + ")");
            Console.Out.Flush();

            if (cfgPath != "" && !File.Exists(cfgPath)) {
                Console.Error.WriteLine(ts + " ERR config file missing: " + cfgPath);
                Console.Error.Flush();
                return 2;
            }

            if (urlArg != "") {
                string suffix = port > 0 ? port.ToString() : new Random().Next(10000, 99999).ToString();
                Console.WriteLine(ts + " INF |  https://fake-" + suffix + ".trycloudflare.com  |");
                Console.Out.Flush();
            }

            TcpListener listener = new TcpListener(IPAddress.Parse("127.0.0.1"), port);
            listener.Start();

            Console.WriteLine(ts + " INF Registered tunnel connection connIndex=0 location=tst01 protocol=http2");
            Console.Out.Flush();

            while (true) {
                TcpClient client = listener.AcceptTcpClient();
                ThreadPool.QueueUserWorkItem(delegate(object state) {
                    TcpClient c = (TcpClient)state;
                    try {
                        NetworkStream s = c.GetStream();
                        s.ReadTimeout = 2000;
                        byte[] buf = new byte[2048];
                        int n = s.Read(buf, 0, buf.Length);
                        string req = Encoding.ASCII.GetString(buf, 0, Math.Max(n, 1));
                        string firstLine = req.Split('\n')[0];
                        string body = firstLine.Contains("/metrics")
                            ? "cloudflared_tunnel_ha_connections 1\n"
                            : "ready";
                        byte[] payload = Encoding.UTF8.GetBytes(body);
                        string hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: " + payload.Length + "\r\nConnection: close\r\n\r\n";
                        byte[] h = Encoding.ASCII.GetBytes(hdr);
                        s.Write(h, 0, h.Length);
                        s.Write(payload, 0, payload.Length);
                        s.Flush();
                    } catch {} finally {
                        try { c.Close(); } catch {}
                    }
                }, client);
            }
        } catch (Exception ex) {
            try {
                Console.Error.WriteLine("FAKE_FATAL: " + ex.GetType().Name + ": " + ex.Message);
                Console.Error.Flush();
            } catch {}
            return 9;
        }
    }
}

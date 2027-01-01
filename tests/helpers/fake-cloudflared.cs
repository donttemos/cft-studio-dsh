using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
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

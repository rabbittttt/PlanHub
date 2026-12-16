// Windows PowerShell 5.1 / .NET Framework. Only HTTP.sys authenticates callers.
// This is the browser-facing listener, never put a connection pool in front of it.
using System;
using System.Collections.Specialized;
using System.Net;
using System.Net.Http;
using System.Security.Principal;
using System.Threading;
using System.Net.NetworkInformation;
using System.Collections.Generic;

public static class PlanHubWindowsEntry
{
    static readonly HashSet<string> Skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "Connection","Keep-Alive","Proxy-Authenticate","Proxy-Authorization","TE","Trailer",
        "Transfer-Encoding","Upgrade","Authorization","Host","Content-Length","Expect",
        "Forwarded","WWW-Authenticate","Server","Date"
    };

    static bool Forward(string name) {
        return !Skip.Contains(name) && !name.StartsWith("X-PlanHub-",StringComparison.OrdinalIgnoreCase)
            && !name.StartsWith("X-Config-",StringComparison.OrdinalIgnoreCase)
            && !name.StartsWith("X-Sop-",StringComparison.OrdinalIgnoreCase)
            && !name.StartsWith("X-Forwarded-",StringComparison.OrdinalIgnoreCase);
    }

    public static string Employee(string name, string domain) {
        if (String.IsNullOrEmpty(name) || String.IsNullOrEmpty(domain) ||
            String.Equals(domain,Environment.MachineName,StringComparison.OrdinalIgnoreCase) ||
            !name.StartsWith(domain + "\\", StringComparison.OrdinalIgnoreCase)) return null;
        string id = name.Substring(domain.Length+1);
        return System.Text.RegularExpressions.Regex.IsMatch(id, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\z")
            && !String.Equals(id,"local-debug",StringComparison.OrdinalIgnoreCase) ? id : null;
    }

    public static void CopyHeaders(HttpRequestMessage message, NameValueCollection headers, Uri site, string employee, string key) {
        foreach(string name in headers.AllKeys) {
            if(!Forward(name))continue;
            string[] values=headers.GetValues(name);
            if(!message.Headers.TryAddWithoutValidation(name,values) && message.Content!=null)
                message.Content.Headers.TryAddWithoutValidation(name,values);
        }
        message.Headers.Host=site.Authority;
        message.Headers.Add("X-PlanHub-User",employee);
        message.Headers.Add("X-PlanHub-Key",key);
    }

    static bool IsLocal(IPAddress address) {
        foreach(var nic in NetworkInterface.GetAllNetworkInterfaces()) {
            if(nic.OperationalStatus!=OperationalStatus.Up)continue;
            foreach(var ip in nic.GetIPProperties().UnicastAddresses)
                if(ip.Address.Equals(address))return true;
        }
        return false;
    }

    public static void Run(string origin, string domain, int port, string key) {
        Uri site = new Uri(origin);
        IPAddress address = IPAddress.Parse(site.Host);
        if(IPAddress.IsLoopback(address) || !IsLocal(address))
            throw new InvalidOperationException("publicOrigin must use an IPv4 address on this computer.");
        using(var server = new HttpListener())
        using(var client = new HttpClient(new HttpClientHandler {
            AllowAutoRedirect=false, UseProxy=false, UseCookies=false, UseDefaultCredentials=false,
            MaxConnectionsPerServer=64
        })) {
            client.Timeout = TimeSpan.FromSeconds(125);
            server.Prefixes.Add(origin + "/");
            server.AuthenticationSchemes = AuthenticationSchemes.Negotiate;
            server.UnsafeConnectionNtlmAuthentication = false;
            server.Start();
            // Closing the parent's private input pipe releases the public URL.
            var guard = new Thread(delegate() { Console.ReadLine(); server.Close(); });
            guard.IsBackground=true;
            guard.Start();
            Console.WriteLine("READY");
            Console.Out.Flush();
            while(server.IsListening) {
                HttpListenerContext context;
                try {context=server.GetContext();}
                catch(HttpListenerException){if(!server.IsListening)break;throw;}
                catch(ObjectDisposedException){break;}
                Relay(context,client,site,domain,port,key);
            }
        }
    }

    static async void Relay(HttpListenerContext ctx, HttpClient client, Uri site, string domain, int port, string key) {
        var request=ctx.Request;
        var response=ctx.Response;
        bool sending=false;
        try {
            response.StatusCode=403;
            var principal=ctx.User as WindowsPrincipal;
            var identity=principal==null?null:principal.Identity as WindowsIdentity;
            if(identity==null || !identity.IsAuthenticated || identity.IsAnonymous || identity.IsGuest) return;
            var employee=Employee(identity.Name,domain);
            string raw=request.RawUrl;
            if(employee==null || !String.Equals(request.Headers["Host"],site.Authority,StringComparison.OrdinalIgnoreCase)
               || String.IsNullOrEmpty(raw) || !raw.StartsWith("/") || raw.StartsWith("//") || raw.Contains("\\")
               || raw.StartsWith("/api/portal/",StringComparison.OrdinalIgnoreCase)) return;
            var target=new Uri("http://127.0.0.1:"+port+raw);
            using(var message=new HttpRequestMessage(new HttpMethod(request.HttpMethod),target)) {
                if(request.HasEntityBody) {
                    message.Content=new StreamContent(request.InputStream);
                    if(request.ContentLength64>=0)message.Content.Headers.ContentLength=request.ContentLength64;
                }
                CopyHeaders(message,request.Headers,site,employee,key);
                using(var result=await client.SendAsync(message,HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false)){
                    response.StatusCode=(int)result.StatusCode;
                    foreach(var header in result.Headers)
                        if(Forward(header.Key))foreach(var value in header.Value)response.AppendHeader(header.Key,value);
                    foreach(var header in result.Content.Headers)
                        if(Forward(header.Key))foreach(var value in header.Value)response.AppendHeader(header.Key,value);
                    bool body=request.HttpMethod!="HEAD" && response.StatusCode!=204 && response.StatusCode!=304;
                    if(result.Content.Headers.ContentLength.HasValue)
                        response.ContentLength64=result.Content.Headers.ContentLength.Value;
                    else if(body)response.SendChunked=true;
                    sending=true;
                    if(body)await result.Content.CopyToAsync(response.OutputStream).ConfigureAwait(false);
                }
            }
        } catch(Exception ex) {
            Console.Error.WriteLine("Windows entry request failed: "+ex.GetType().Name);
            try {if(sending)response.Abort();else response.StatusCode=502;}catch(Exception){}
        } finally {
            try {response.Close();}catch(Exception){}
        }
    }
}

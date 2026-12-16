// Windows PowerShell 5.1 / .NET Framework. Inbound Windows authentication
// only. The worker has no listener. Its only transport is the launcher's pipe.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.RegularExpressions;

public sealed class PlanHubWindowsEntry : IDisposable
{
    // SSPI structures are pointer-sized on 64-bit Windows.
    [StructLayout(LayoutKind.Sequential)] struct Handle { public IntPtr Lower, Upper; }
    [StructLayout(LayoutKind.Sequential)] struct Buffer {
        public int Size, Type;
        public IntPtr Data;
    }
    [StructLayout(LayoutKind.Sequential)] struct Descriptor {
        public int Version, Count;
        public IntPtr Buffers;
        public Descriptor(IntPtr data) { Version=0; Count=1; Buffers=data; }
    }

    [DllImport("secur32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int AcquireCredentialsHandleW(IntPtr principal, string package, int usage,
        IntPtr logon, IntPtr auth, IntPtr callback, IntPtr arg, out Handle credential, out long expiry);
    [DllImport("secur32.dll")]
    static extern int AcceptSecurityContext(ref Handle credential, IntPtr previous, ref Descriptor input,
        int flags, int representation, out Handle context, ref Descriptor output, out int attributes, out long expiry);
    [DllImport("secur32.dll")] static extern int QuerySecurityContextToken(ref Handle context, out IntPtr token);
    [DllImport("secur32.dll")] static extern int FreeContextBuffer(IntPtr buffer);
    [DllImport("secur32.dll")] static extern int DeleteSecurityContext(ref Handle context);
    [DllImport("secur32.dll")] static extern int FreeCredentialsHandle(ref Handle credential);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    const int Inbound=1, Token=2, Connection=0x800, AllocateMemory=0x100, ContinueNeeded=0x90312;
    Handle credential;
    readonly Dictionary<string,Handle> pending=new Dictionary<string,Handle>();
    readonly string domain;

    public PlanHubWindowsEntry(string domain) {
        this.domain=domain;
        long expiry;
        if(AcquireCredentialsHandleW(IntPtr.Zero,"Negotiate",Inbound,IntPtr.Zero,IntPtr.Zero,
            IntPtr.Zero,IntPtr.Zero,out credential,out expiry)!=0)
            throw new InvalidOperationException("Windows Negotiate is unavailable.");
    }

    public static string Employee(string name, string domain) {
        if (String.IsNullOrEmpty(name) || String.IsNullOrEmpty(domain) ||
            String.Equals(domain,Environment.MachineName,StringComparison.OrdinalIgnoreCase) ||
            !name.StartsWith(domain + "\\", StringComparison.OrdinalIgnoreCase)) return null;
        string id = name.Substring(domain.Length+1);
        return Regex.IsMatch(id, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\z")
            && !String.Equals(id,"local-debug",StringComparison.OrdinalIgnoreCase) ? id : null;
    }

    string VerifiedEmployee(ref Handle context) {
        IntPtr token;
        if(QuerySecurityContextToken(ref context,out token)!=0)return null;
        try {
            using(var identity=new WindowsIdentity(token)) {
                if(!identity.IsAuthenticated || identity.IsAnonymous || identity.IsGuest || identity.IsSystem)return null;
                return Employee(identity.Name,domain);
            }
        } finally {CloseHandle(token);}
    }

    static IntPtr Pointer(object value) {
        IntPtr ptr=Marshal.AllocHGlobal(Marshal.SizeOf(value));
        Marshal.StructureToPtr(value,ptr,false);
        return ptr;
    }

    // Calls are serialized on the pipe. Keep a context only while Windows
    // requests another negotiation round. Never impersonate the client.
    string Step(string id,string input) {
        Handle context;
        bool hasPrevious=pending.TryGetValue(id,out context);
        if(hasPrevious)pending.Remove(id);
        IntPtr previous=IntPtr.Zero, data=IntPtr.Zero, incoming=IntPtr.Zero, outgoing=IntPtr.Zero;
        Buffer result=new Buffer();
        try {
            if(input=="-")return null;
            if(input.Length>90000 || pending.Count>=256)return "DENIED";
            byte[] bytes=Convert.FromBase64String(input);
            if(hasPrevious)previous=Pointer(context);
            data=Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes,0,data,bytes.Length);
            incoming=Pointer(new Buffer {Type=Token, Size=bytes.Length, Data=data});
            outgoing=Pointer(new Buffer {Type=Token});
            Descriptor request=new Descriptor(incoming), reply=new Descriptor(outgoing);
            long expiry;
            int attributes;
            Handle next;
            int status=AcceptSecurityContext(ref credential,previous,ref request,Connection|AllocateMemory,
                0x10,out next,ref reply,out attributes,out expiry);
            result=(Buffer)Marshal.PtrToStructure(outgoing,typeof(Buffer));
            if(status!=0 && status!=ContinueNeeded)return "DENIED";
            context=next;
            string extra="";
            if(result.Size>0) {
                byte[] output=new byte[result.Size];
                Marshal.Copy(result.Data,output,0,output.Length);
                extra=" "+Convert.ToBase64String(output);
            }
            if(status==ContinueNeeded) {
                pending.Add(id,context);
                return "CONTINUE"+extra;
            }
            string employee=VerifiedEmployee(ref context);
            return employee==null ? "DENIED" : "OK "+employee+extra;
        } finally {
            if(!pending.ContainsKey(id) && (context.Lower!=IntPtr.Zero || context.Upper!=IntPtr.Zero))
                DeleteSecurityContext(ref context);
            if(result.Data!=IntPtr.Zero)FreeContextBuffer(result.Data);
            Marshal.FreeHGlobal(previous);
            Marshal.FreeHGlobal(incoming);
            Marshal.FreeHGlobal(outgoing);
            Marshal.FreeHGlobal(data);
        }
    }

    public void Dispose() {
        foreach(var value in pending.Values){Handle item=value;DeleteSecurityContext(ref item);}
        pending.Clear();
        FreeCredentialsHandle(ref credential);
    }

    public void Run() {
        Console.WriteLine("READY");
        Console.Out.Flush();
        string line;
        while((line=Console.ReadLine())!=null) {
            string[] fields=line.Split(' ');
            if(fields.Length!=2 || !Regex.IsMatch(fields[0],@"\A[a-f0-9]{32}\z"))return;
            string answer;
            try {answer=Step(fields[0],fields[1]);}
            catch(Exception) {answer="DENIED";}
            if(answer!=null) {
                Console.WriteLine(fields[0]+" "+answer);
                Console.Out.Flush();
            }
        }
    }
}

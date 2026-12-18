using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;
using System.Threading.Tasks;
using System.Globalization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
class MisWindow : Form {
 const string Site="http://vhcmis.viva.local",Report="/Production/ChangeLineStatusExcelReport.aspx";
 static string root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments),"Codex","VHCMIS-local");
 static string queue=Path.Combine(root,"request.txt");
 WebView2 web=new WebView2(){Dock=DockStyle.Fill};
 Label note=new Label(){Dock=DockStyle.Top,Height=44,TextAlign=System.Drawing.ContentAlignment.MiddleLeft,Text="  正在打开公司内网登录页…"};
 Timer timer=new Timer(){Interval=2000};
 bool busy=false,ready=false; string expected=null; TaskCompletionSource<string> done;
 void State(string msg){note.Text="  "+msg; File.WriteAllText(Path.Combine(root,"window-status.txt"),DateTime.Now.ToString("s")+" "+msg,Encoding.UTF8);}
 static bool Original(string u){Uri a;return Uri.TryCreate(u,UriKind.Absolute,out a)&&a.GetLeftPart(UriPartial.Authority).Equals(Site,StringComparison.OrdinalIgnoreCase);}
 public MisWindow(){Directory.CreateDirectory(root);Text="VHCMIS  |  Windows 内嵌浏览器  |  vhcmis.viva.local";Width=1160;Height=840;StartPosition=FormStartPosition.CenterScreen;Controls.Add(web);Controls.Add(note);Shown+=async (s,e)=>{try{await Open();}catch(Exception x){State("启动失败 "+x.Message);}};FormClosed+=(s,e)=>{State("窗口已关闭");};}
 async Task Open(){
 var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(root,"webview-profile"));
 await web.EnsureCoreWebView2Async(env);var w=web.CoreWebView2;
 w.Settings.IsPasswordAutosaveEnabled=false;w.Settings.IsGeneralAutofillEnabled=false;w.Settings.AreDevToolsEnabled=false;
 w.NavigationStarting+=(s,e)=>{if(!Original(e.Uri)&&e.Uri!="about:blank")e.Cancel=true;};
 w.NewWindowRequested+=(s,e)=>{e.Handled=true;if(Original(e.Uri))w.Navigate(e.Uri);};
 w.NavigationCompleted+=(s,e)=>{ready=e.IsSuccess; if(!ready||!Original(w.Source))return;string p=new Uri(w.Source).AbsolutePath;
 if(!busy)State(IsLogin(p)?"请直接在下方 VHCMIS 网页登录。登录后请保留此窗口。":"网页已打开 "+p+"  |  请保留窗口，等待下载。");};
 w.DownloadStarting+=(s,e)=>{
 if(expected==null||!Original(e.DownloadOperation.Uri)){e.Cancel=true;return;}
 string name=Path.GetFileName(e.ResultFilePath);
 if(!name.EndsWith(".xlsx",StringComparison.OrdinalIgnoreCase)){e.Cancel=true;done.TrySetResult("格式不符");return;}
 string dir=Path.Combine(root,"inbox",DateTime.Now.ToString("yyyyMMdd-HHmmss-fff"));Directory.CreateDirectory(dir);
 string dest=Path.Combine(dir,name);e.ResultFilePath=dest;e.Handled=true;expected=null;
 var op=e.DownloadOperation;var result=done;
 op.StateChanged+=(a,b)=>{if(op.State==CoreWebView2DownloadState.Completed)result.TrySetResult("OK "+name);else if(op.State==CoreWebView2DownloadState.Interrupted)result.TrySetResult("下载中断");};
 };
 timer.Tick+=async(s,e)=>{if(!ready||busy||!Original(w.Source)||IsLogin(new Uri(w.Source).AbsolutePath)||!File.Exists(queue))return;
 busy=true;try{string job=File.ReadAllText(queue).Trim();File.Delete(queue);await Run(job);}catch(Exception x){expected=null;State("已暂停 "+x.Message);}finally{busy=false;}};
 timer.Start();w.Navigate(Site+"/Login.aspx");
 }
 bool IsLogin(string p){p=p.ToLowerInvariant();return p.Contains("login")||p.Contains("redirect")||p.Contains("logout");}
 async Task Run(string job){
 var w=web.CoreWebView2;var parts=job.Split('|');
 if(parts.Length!=3)throw new Exception("任务格式错误");var start=DateTime.ParseExact(parts[1],"yyyy-MM-dd",CultureInfo.InvariantCulture);var end=DateTime.ParseExact(parts[2],"yyyy-MM-dd",CultureInfo.InvariantCulture);
 if((end-start).Days<0||(end-start).Days>8)throw new Exception("仅允许 1 至 9 天");
 if(new Uri(w.Source).AbsolutePath!=Report){State("正在打开报表页面…");ready=false;w.Navigate(Site+Report);for(int i=0;i<120&&!ready;i++)await Task.Delay(1000);}
 if(!ready||!Original(w.Source)||new Uri(w.Source).AbsolutePath!=Report)throw new Exception("请登录后重新运行");
 int count=0;
 foreach(string code in parts[0].Split(',')){
 string btn,field;
 switch(code){case "jobs":btn="BtnActiveJobsSummary";field="";break;case "tube":btn="BtnDailyProduction";field="Production";break;case "cap":btn="BtnDailyCapProduction";field="CapProduction";break;case "meter":btn="BtnDailyCapProductionByMeter";field="CapProductionByMeter";break;case "ink":btn="BtnDailyMatteInkProduction";field="MatteInkProduction";break;case "tubecheck":btn="BYPeriod_ExportButton";field="P";break;default:throw new Exception("未知报表");}
 if(count>0){State("上一份已保存，间隔 30 秒后继续。关闭窗口可停止。");await Task.Delay(30000);}
 if(!Original(w.Source)||new Uri(w.Source).AbsolutePath!=Report)throw new Exception("登录状态变化");
 State("正在下载 "+code+"，请勿重复点击。");done=new TaskCompletionSource<string>();expected=btn;
 string js="(()=>{const el=x=>document.getElementById('MainContent_MainContent_'+x);let b=el('"+btn+"');if(!b||b.disabled)return false;";
 if(field!="")js+="let a=el('txt"+field+"StartDate'),z=el('txt"+field+"EndDate');if(!a||!z)return false;a.value='"+start.ToString("MM/dd/yyyy",CultureInfo.InvariantCulture)+"';z.value='"+end.ToString("MM/dd/yyyy",CultureInfo.InvariantCulture)+"';";
 js+="b.click();return true})()";
 if(await w.ExecuteScriptAsync(js)!="true")throw new Exception("找不到对应的导出按钮");
 if(await Task.WhenAny(done.Task,Task.Delay(180000))!=done.Task)throw new Exception("等待下载超时，未重试");
 string res=await done.Task;if(!res.StartsWith("OK "))throw new Exception(res);
 File.AppendAllText(Path.Combine(root,"download.log"),DateTime.Now.ToString("s")+" "+res+Environment.NewLine,Encoding.UTF8);count++;
 }
 State("完成下载 "+count+" 份。可继续保留此窗口。");
 }
 [STAThread] static void Main(){Application.EnableVisualStyles();Application.Run(new MisWindow());}
}

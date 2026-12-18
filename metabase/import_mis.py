"""VHCMIS Excel intake. Writes only through the dedicated local entry point."""
from pathlib import Path
from datetime import datetime,date,timedelta
import csv,hashlib,json,re,os,subprocess,sys,calendar,io
from collections import Counter, defaultdict
from openpyxl import load_workbook
HERE=Path(__file__).resolve().parent
LAYOUTS=json.loads((HERE/'layouts.json').read_text(encoding='utf-8-sig'))
HOME=Path(os.environ['VHCMIS_HOME'])
SOURCE=Path(os.environ['VHCMIS_SOURCE'])
MONTHS={x.upper():k for k,x in enumerate(calendar.month_abbr) if x}
DAILY={'tube','ink','cap_meter','cap_pack','qc','cancel','scan'}
def encode(o):
 return json.dumps(o,sort_keys=True,ensure_ascii=False,default=lambda x:x.isoformat(),separators=(',',':'),allow_nan=False)
def hashof(x):return hashlib.sha256(x if isinstance(x,bytes) else encode(x).encode()).hexdigest()
def s(x):return '' if x is None else str(x).strip()
def number(x):
 v=s(x)
 if not v:return None
 if not re.fullmatch(r'[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)',v):raise ValueError('数量无法解析')
 return int(v.replace(',',''))
def day(x):
 if isinstance(x,datetime):return x.date().isoformat()
 if isinstance(x,date):return x.isoformat()
 if s(x).upper() in {'','TBA','TBD','N/A'}:return None
 for f in ('%m/%d/%Y','%Y-%m-%d','%m-%d-%Y','%b %d, %Y'):
  try:return datetime.strptime(s(x),f).date().isoformat()
  except ValueError:pass
 raise ValueError('日期格式不支持')
def moment(x):
 if isinstance(x,datetime):return x
 for f in ('%m/%d/%Y %I:%M:%S %p','%b %d %Y %I:%M%p','%m/%d/%Y %H:%M:%S'):
  try:return datetime.strptime(s(x),f)
  except ValueError:pass
 raise ValueError('时间格式不支持')
def splitqty(x):
 m=re.fullmatch(r'([+-]?[\d,]+)(?:\s*\(([\d,]+)\))?',s(x))
 if not m:raise ValueError('复合数量待人工确认')
 return number(m[1]),number(m[2])
def parse_stock(path):
 data=path.read_bytes()
 source=csv.DictReader(io.StringIO(data.decode('utf-8-sig')))
 required={'job_id','received','consumed','on_hand','consumed_last_3_days','last_movement'}
 if set(source.fieldnames or [])!=required:raise ValueError('盖子仓 CSV 的字段与 Carbon 导出不符')
 stamp=datetime.fromtimestamp(path.stat().st_mtime)
 explicit=re.fullmatch(r'cap_stock[-_](\d{4}-\d\d-\d\d)\.csv',path.name,re.I)
 if explicit:asof=day(explicit[1])
 elif path.parent.name=='carbon-data':asof=day(path.parent.parent.name)
 else:asof=day(stamp)
 seen=set();rows=[]
 for rn,r in enumerate(source,2):
  job=s(r['job_id'])
  if not job or job in seen or None in r:raise ValueError('库存缺失单号或同一快照存在重复工单')
  seen.add(job)
  facts=dict(release=job,qty=number(r['on_hand']),received=number(r['received']),consumed=number(r['consumed']),used3=number(r['consumed_last_3_days']),last_movement=day(r['last_movement']))
  if None in [facts['qty'],facts['received'],facts['consumed']] or (facts['last_movement'] and facts['last_movement']>asof):raise ValueError('盖子库存缺少数量或变动日晚于快照')
  rows.append(dict(tab='cap_stock',rn=rn,role='detail',raw=r,f=facts))
 bid=hashof(['cap_stock',asof,sorted(encode(r['f']) for r in rows)])
 meta=dict(id=bid,file_sha=hashof(data),filename=path.name,kind='cap_stock',product='',begin=asof,end=asof,observed=stamp.isoformat(),detail=len(rows),control=0,age=0,layout=0,checks=['unique_job'])
 return meta,rows

def parse(path):
 if path.suffix.lower()=='.csv':return parse_stock(path)
 data=path.read_bytes()
 w=load_workbook(io.BytesIO(data),read_only=True,data_only=False,keep_links=False)
 sheets={}
 try:
  for sheet in w:
   rows=[]
   for row in sheet:
    if any(c.data_type in ('e','f') for c in row):raise ValueError('发现公式或错误值，需核对')
    rows.append([c.value for c in row])
   if not rows:raise ValueError('没有表头')
   sheets[sheet.title]=rows
 finally:w.close()
 match=[a for a in LAYOUTS if set(a['sheets'])==set(sheets) and all(Counter(v)==Counter(sheets[t][0]) for t,v in a['sheets'].items())]
 if len(match)!=1:raise ValueError('工作表或列名与已验证版本不同')
 kind=match[0]['kind']; first=next(iter(match[0]['sheets']))
 name=path.name; when=datetime.fromtimestamp(path.stat().st_mtime)
 dates=re.findall(r'(?<!\d)\d\d-\d\d-\d{4}(?!\d)',name)
 a=day(dates[0]) if dates else None; z=day(dates[-1]) if dates else None
 product=''
 if kind=='variance':
  m=re.match(r'(TUBE|MATTEINK|JAR|DROPPER|DEOSTICK) Short Ship & Over Produced - ([a-zA-Z]{3}) (\d{4})',name,re.I)
  if not m:raise ValueError('无法识别产品和锁定月份')
  product=m[1].upper();month=MONTHS[m[2].upper()];year=int(m[3])
  a=date(year,month,1).isoformat();z=date(year,month,calendar.monthrange(year,month)[1]).isoformat()
 elif kind in ('jobs','schedule','demand','fg'):
  a=z=when.date().isoformat()
  if kind=='fg':
   product=first.split()[0];m=re.search(r'[A-Za-z]{3} \d{1,2}, \d{4}',name)
   if not m:raise ValueError('未识别库存日期')
   a=z=day(m[0])
 elif not a or not z or a>z:raise ValueError('文件名缺少有效查询日期')
 if kind=='finished':product=first.split()[1]
 if kind=='scan' and 'shift-all' not in name.lower():raise ValueError('只允许全班次转仓表')
 rows=[]; checks=[]; normalized=[]; stock={}; ages=defaultdict(set)
 for title,headers in match[0]['sheets'].items():
  values=sheets[title]; customer=None; relevant=[]
  for rownum,rr in enumerate(values[1:],2):
   raw=dict(zip(values[0],rr));r=[raw[h] for h in headers]
   use=any(s(x) for x in r)
   if kind in ('fg','finished','available','shipped','shipping_plan','demand'):use=bool(s(r[1]))
   if kind in ('cap_check','tube_check'):use=bool(s(r[0])) and s(r[0])!='Total'
   if kind=='orders_size':use=s(r[0]) not in ('','Output','Total')
   if kind=='schedule':use=bool(s(r[0]))
   if kind=='scan_check':use=s(r[0]) in ('1','2','3')
   role='layout';f={}
   if use:
    role='detail'
    if kind in ('cap_check','tube_check','scan_check','orders_size') or title=='Customer In Summary Total':role='control'
    if kind=='fg' and title!=first:role='age'
    relevant.append(r)
    if kind in ('tube','cap_meter','ink'):
     start=number(r[8]);end=number(r[9]);cavity=number(r[6])
     cyc=float(s(r[7])) if s(r[7]) else None
     f=dict(release=s(r[0]),machine=s(r[3]),mold=s(r[4]),shift=s(r[20]),day=day(r[19]),qty=number(r[12]),meter=(end-start)*cavity if None not in (start,end,cavity) else None,cycle=cyc)
    elif kind=='cap_pack':
     f=dict(release=s(r[0]),day=day(r[1]),shift=s(r[2]),machine=s(r[3]),mold=s(r[4]),qty=number(r[14]),barcode=s(r[24]))
    elif kind=='qc':
     f=dict(release=s(r[0]),day=day(r[1]),status=title,disposition='approved' if 'Approved' in s(r[2]) else 'held' if 'Held' in s(r[2]) else None)
    elif kind=='scan':
     stamp=moment(r[14])
     # A scan may have only the label's Quantity, with no posted QTY or transaction.
     posted=number(r[11])
     tx=moment(r[15]) if s(r[15]) else None
     label_only=posted is None and tx is None and not s(r[12]) and bool(s(r[0])) and bool(re.fullmatch(r'\d+',s(r[10])))
     f=dict(release=s(r[1]),barcode=s(r[0]),machine=s(r[6]),mold=s(r[7]),shift=s(r[5]),prod_day=day(r[4]),day=day(stamp),qty=number(r[10]) if label_only else posted,status=s(r[12]) or None,scan_at=stamp,transaction_at=tx,scan_day=day(stamp-timedelta(hours=8)),scan_shift=(stamp.hour//8-1)%3+1,diameter=s(r[3]))
     if label_only:f.update(qty_source='Quantity',posted_qty=None)
    elif kind=='cancel':
     stamp=moment(r[8]);f=dict(release=s(r[1]),barcode=s(r[0]),qty=number(r[6]),day=day(stamp),transaction_at=stamp,customer=s(r[2]),prod_day=day(r[7]))
    elif kind=='fg':
     key=s(r[1]);f=dict(release=key,customer=s(r[0]),qty=number(r[4]),stock_days=number(r[9]),completion=day(r[7]))
     if role=='age':ages[title].add(encode(r))
     else:stock[encode(r)]=f
    elif kind=='schedule':
     f=dict(release=s(r[0]),status=s(r[1]),customer=s(r[3]),qty=number(r[38]),diameter=s(r[13]),planned=day(r[52]),final_date=day(r[53]),order_no=s(r[2]))
    elif kind=='jobs':
     q,aux=splitqty(r[7]);f=dict(release=s(r[0]),machine=s(r[2]),customer=s(r[3]),qty=q,aux=aux,target=number(r[4]),diameter=s(r[1]))
    elif kind=='variance':
     if s(r[1]).upper()!=product:raise ValueError('文件名与产品列不一致')
     q,aux=splitqty(r[5]);f=dict(release=s(r[0]),status=title,customer=s(r[2]),qty=q,aux=aux,target=number(r[3]),machine=s(r[6]))
    elif kind=='demand':
     f=dict(diameter=s(r[0]),day=date(int(r[1]),MONTHS[s(r[2]).upper()],1),target=number(r[3]),qty=number(r[4]),shipped=number(r[5]),pending=number(r[6]))
    elif kind in ('available','shipped','finished'):
     customer=s(r[0]) or customer
     if not customer:raise ValueError('无法补齐客户分组')
     f=dict(customer=customer,release=s(r[1]),qty=number(r[4]),pallets=number(r[3]),diameter=s(r[2]) if 'Product' not in headers else None,completion=day(r[5]) if kind=='finished' else None)
    elif kind=='shipping_plan':f=dict(release=s(r[1]),customer=s(r[7]),status=s(r[6]),target=number(r[10]),qty=number(r[14]),completion=day(r[15]),planned=day(r[11]))
    elif kind=='customer_pallet':
     if title=='Customer In Summary':f=dict(release=s(r[1]),barcode=s(r[0]),qty=number(r[6]),status=s(r[11]),machine=s(r[2]))
     elif title=='Customer Out Summary':f=dict(release=s(r[8]),qty=number(r[14]))
     else:f=dict(release=s(r[0]),qty=number(r[2]),status=s(r[6]))
    elif kind in ('cap_check','tube_check'):f=dict(machine=s(r[0]),qty=number(r[8]),meter=number(r[4]))
    elif kind=='scan_check':f=dict(shift=s(r[0]),diameter=s(r[1]),qty=number(r[2]),pallets=number(r[3]))
    elif kind=='orders_size':f=dict(diameter=s(r[0]),qty=number(r[1]))
    if kind in DAILY:
     if not f.get('day') or not a<=f['day']<=z:raise ValueError('明细日期超出文件区间')
     if not f.get('release') or (kind!='qc' and f.get('qty') is None):raise ValueError('缺少关键工单或数量')
    if kind in ('tube','cap_meter','cap_pack','ink') and (not f['machine'] or not f['shift']):raise ValueError('缺少机台或班次')
    normalized.append(encode([title,{k:(v.strip() if isinstance(v,str) else v) for k,v in raw.items()}]))
   elif kind in ('available','shipped'):customer=None
   rows.append(dict(tab=title,rn=rownum,role=role,raw=raw,f=f))
  if relevant and kind in ('fg','finished','available','shipped','schedule','demand','cap_check','tube_check','orders_size','scan_check'):
   qcol,tcol={'schedule':(38,52),'demand':(3,3),'orders_size':(1,1),'cap_check':(8,8),'tube_check':(8,8),'scan_check':(2,2)}.get(kind,(4,4))
   marker=51 if kind=='schedule' else 2 if kind=='demand' else 0
   candidates=[[d[h] for h in headers] for d in [dict(zip(values[0],rr)) for rr in values[1:]]]
   totals=[r for r in candidates if s(r[marker]).lower().rstrip(':')==('total' if kind in ('orders_size','tube_check','cap_check') else 'grand total')]
   if len(totals)!=1 or sum(number(r[qcol]) or 0 for r in relevant)!=number(totals[0][tcol]):raise ValueError(title+' 总计校验失败')
   checks.append(title)
 if kind=='fg':
  if not all(items<=stock.keys() for items in ages.values()):raise ValueError('库龄子表与主表不符')
  for k,f in stock.items():
   for label in ('3','6'):f['over'+label]=any(k in items for t,items in ages.items() if '> '+label+'Months' in t)
 if kind=='customer_pallet':
  aa=Counter();bb=Counter()
  for row in rows:
   f=row['f']
   if row['tab']=='Customer In Summary' and f.get('status')=='Available':aa[f['release']]+=f['qty']
   if row['role']=='control':bb[f['release']]+=f['qty']
  if aa!=bb:raise ValueError('客户库存对账失败')
  checks.append('available')
 roles=Counter(r['role'] for r in rows)
 bid=hashof([kind,product,a,z,sorted(normalized)])
 meta=dict(id=bid,file_sha=hashof(data),filename=name,kind=kind,product=product,begin=a,end=z,observed=when.isoformat(),detail=roles['detail'],control=roles['control'],age=roles['age'],layout=roles['layout'],checks=checks)
 return meta,rows
def psql(sql):
 p=subprocess.run([str(Path(os.environ['VHCMIS_BIN'])/'psql.exe'),'-X','-qAtw','-v','ON_ERROR_STOP=1','-f','-'],input=sql.encode(),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 if p.returncode:raise RuntimeError(p.stderr.decode('utf8','replace')[:500])
 return p.stdout.decode().strip()
def main():
 review='--review' in sys.argv
 daily_date=sys.argv[sys.argv.index('--daily-date')+1] if '--daily-date' in sys.argv else None
 through=sys.argv[sys.argv.index('--through')+1] if '--through' in sys.argv else daily_date
 if not review and (os.environ.get('PGHOST'),os.environ.get('PGPORT'),os.environ.get('PGDATABASE'))!=('127.0.0.1','55432','vhcmis'):raise RuntimeError('Local MIS only')
 if daily_date:
  if date.fromisoformat(daily_date).isoformat()!=daily_date:raise ValueError('Invalid daily date')
  if date.fromisoformat(through).isoformat()!=through or not 0<=(date.fromisoformat(through)-date.fromisoformat(daily_date)).days<=7:raise ValueError('Invalid range')
  run_dir=HOME/'daily'/daily_date if through==daily_date else HOME/'history'/(daily_date+'_'+through)
  files=list(run_dir.glob('*/*.xlsx'))
  if any(p.resolve().parent.parent!=run_dir.resolve() for p in files):raise ValueError('Invalid run path')
 else:
  files=[*SOURCE.glob('*.xlsx'),*(HOME/'inbox').rglob('*.xlsx')]
  files.extend(p for p in SOURCE.glob('cap_stock*.csv') if re.fullmatch(r'cap_stock(?:[-_]\d{4}-\d\d-\d\d)?\.csv',p.name,re.I))
 if not daily_date and '--historical-example' in sys.argv:
  for group in ['2026-11-4','2026-11-5']:
   folder=SOURCE.parent/'report'/group
   files.extend([folder/'Active Jobs Summary.xlsx',folder/'Tube Master Schedule With Total.xlsx',folder/'carbon-data'/'cap_stock.csv'])
  files.extend([folder/'Daily Cap Production 10-29-2026 To 11-05-2026.xlsx',folder/'Daily Tube Production 10-29-2026 To 11-05-2026.xlsx'])
 files=sorted([p for p in files if not p.name.startswith('~$')],key=lambda p:p.stat().st_mtime)
 if not files:raise RuntimeError('No Excel files')
 known=set() if review else set(psql("SELECT file_sha||'|'||filename||'|'||observed::text FROM mis_raw.source_file;").splitlines())
 errors=[];unique={};ms=[];newrows=[];skip=0
 for path in files:
  try:
   if not review:
    stamp=datetime.fromtimestamp(path.stat().st_mtime).isoformat(sep=' ',timespec='microseconds').rstrip('0').rstrip('.')
    if hashof(path.read_bytes())+'|'+path.name+'|'+stamp in known:skip+=1;continue
   m,rr=parse(path)
   if daily_date:
    if m['kind']!=path.parent.name:raise ValueError('下载的报表类型与预期不一致')
    if through!=daily_date and m['kind'] not in {'tube','cap_meter','cap_pack','finished','shipped','available','shipping_plan','scan','qc','cancel','customer_pallet'}:raise ValueError('不支持回溯这类报表')
    if m['kind'] not in {'jobs','schedule','fg'} and (m['begin']!=daily_date or m['end']!=through):raise ValueError('下载的报表日期与所选日期不一致')
    if m['kind'] in {'fg','finished'} and m['product']!='Tube':raise ValueError('应为软管报表')
   ms.append(m)
   if m['id'] not in unique:
    unique[m['id']]=m
    for row in rr:row['bid']=m['id']
    newrows.extend(rr)
  except Exception as exc:errors.append(path.name+' | '+str(exc))
 summary=dict(files=len(files),already_loaded=skip,read=len(ms),unique_in_run=len(unique),roles=dict(Counter(t['role'] for t in newrows)),errors=errors)
 if not review and ms:
  def copy(table,records):
   return "COPY "+table+"(j) FROM STDIN WITH (FORMAT csv, DELIMITER E'\\x1f', QUOTE E'\\x1e');\n"+''.join(encode(t)+'\n' for t in records)+"\\.\n"
  sql="BEGIN;\nSELECT pg_advisory_xact_lock(17125688);\nCREATE TEMP TABLE meta(j jsonb) ON COMMIT DROP;CREATE TEMP TABLE incoming(j jsonb) ON COMMIT DROP;\n"
  sql+=copy('meta',ms)+copy('incoming',newrows)+(HERE/'load.sql').read_text(encoding='utf-8-sig')+'\nCOMMIT;\n'
  psql(sql)
 if not review:summary['database']=json.loads(psql((HERE/'verify.sql').read_text(encoding='utf-8-sig')))
 print(json.dumps(summary,ensure_ascii=False,indent=2))
 if not review:
  target=(run_dir/'import.json') if daily_date else (HOME/'last-import.json')
  target.write_text(json.dumps(summary,ensure_ascii=False,indent=2),encoding='utf8')
 if errors:sys.exit(2)
if __name__=='__main__':main()

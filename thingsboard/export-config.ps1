# 从本机 ThingsBoard 数据库导出 VIVA 自定义配置到 config\，供新实例（例如 Docker）在网页里导入。
# 只读数据库。设备配置的 provision key / secret 会替换成占位符，不会写进文件。
. (Join-Path $PSScriptRoot 'common.ps1')
Start-LocalPostgres
Set-LocalDatabaseCredential

$outDir = Join-Path $PSScriptRoot 'config'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$psql = Join-Path $pgBin 'psql.exe'

function Invoke-Export([string]$Sql, [string]$FileName) {
    $sqlFile = [System.IO.Path]::GetTempFileName()
    try {
        [System.IO.File]::WriteAllText($sqlFile, $Sql, (New-Object System.Text.UTF8Encoding $false))
        $target = Join-Path $outDir $FileName
        & $psql -h 127.0.0.1 -p 5433 -U thingsboard -d thingsboard -At -v ON_ERROR_STOP=1 -f $sqlFile -o $target
        if ($LASTEXITCODE -ne 0) { throw ('Export failed: ' + $FileName) }
        Write-Output ('Exported ' + $target)
    } finally {
        Remove-Item -LiteralPath $sqlFile -ErrorAction SilentlyContinue
    }
}

$env:PGPASSWORD = $env:SPRING_DATASOURCE_PASSWORD
$env:PGCLIENTENCODING = 'UTF8'
try {
    # 设备配置：清掉 key/secret、默认规则链和仪表盘（新实例里 ID 不同，导入后再选）。
    Invoke-Export @"
select jsonb_pretty(jsonb_build_object(
  'name', name, 'description', description, 'type', type, 'transportType', transport_type,
  'provisionType', provision_type, 'provisionDeviceKey', 'CHANGE_ME_PROVISION_KEY',
  'defaultQueueName', default_queue_name, 'default', false,
  'profileData', case when profile_data->'provisionConfiguration' ? 'provisionDeviceSecret'
    then jsonb_set(profile_data, '{provisionConfiguration,provisionDeviceSecret}', '"CHANGE_ME_PROVISION_SECRET"')
    else profile_data end))
from device_profile where name = 'VIVA板子';
"@ 'device-profile-viva.json'

    # 规则链：按 ThingsBoard 规则链导出格式拼出来（节点 + 连线）。
    Invoke-Export @"
with c as (select * from rule_chain where name = 'VIVA 板子自动认领'),
n as (select rn.*, (row_number() over (order by rn.created_time, rn.id) - 1)::int as idx
      from rule_node rn join c on rn.rule_chain_id = c.id)
select jsonb_pretty(jsonb_build_object(
  'ruleChain', jsonb_build_object('name', c.name, 'type', c.type, 'root', false, 'debugMode', false,
    'configuration', c.configuration::jsonb, 'additionalInfo', c.additional_info::jsonb),
  'metadata', jsonb_build_object(
    'firstNodeIndex', (select idx from n where n.id = c.first_rule_node_id),
    'nodes', (select jsonb_agg(jsonb_build_object('type', type, 'name', name,
        'singletonMode', singleton_mode, 'queueName', queue_name,
        'configurationVersion', configuration_version,
        'configuration', configuration::jsonb, 'additionalInfo', additional_info::jsonb) order by idx) from n),
    'connections', (select coalesce(jsonb_agg(jsonb_build_object('fromIndex', f.idx, 'toIndex', t.idx,
        'type', r.relation_type) order by f.idx, t.idx, r.relation_type), '[]'::jsonb)
      from relation r join n f on f.id = r.from_id join n t on t.id = r.to_id
      where r.from_type = 'RULE_NODE' and r.to_type = 'RULE_NODE' and r.relation_type_group = 'RULE_NODE'),
    'ruleChainConnections', '[]'::jsonb)))
from c;
"@ 'rule-chain-viva-claim.json'

    Invoke-Export @"
select jsonb_pretty(jsonb_build_object('title', title, 'configuration', configuration::jsonb))
from dashboard where title = 'VIVA 板子管理';
"@ 'dashboard-viva-boards.json'

    Invoke-Export @"
select jsonb_pretty(jsonb_build_object('title', title, 'configuration', configuration::jsonb))
from dashboard where title = 'VIVA 工厂板子状态位置图';
"@ 'dashboard-viva-floor-map.json'

    # 机台资产：名称、类型、标签 + 服务器属性，CSV 可在“资产 → 导入”里批量导入。
    Invoke-Export @"
\pset format csv
\pset tuples_only off
with v as (
  select a.entity_id, k.key,
         coalesce(a.str_v, a.long_v::text, a.dbl_v::text, a.bool_v::text, a.json_v::text) as val
  from attribute_kv a join key_dictionary k on k.key_id = a.attribute_key
  where a.attribute_type = 2)
select s.name, s.type, s.label,
  max(val) filter (where key = 'machine') as machine,
  max(val) filter (where key = 'machine_type') as machine_type,
  max(val) filter (where key = 'machine_group') as machine_group,
  max(val) filter (where key = 'registered_machine') as registered_machine,
  max(val) filter (where key = 'registration_status') as registration_status,
  max(val) filter (where key = 'registered_ip') as registered_ip,
  max(val) filter (where key = 'registered_technical_issues') as registered_technical_issues,
  max(val) filter (where key = 'registered_support_notes') as registered_support_notes
from asset s left join v on v.entity_id = s.id
where s.type = '机台'
group by s.id, s.name, s.type, s.label
order by s.name;
"@ 'assets-machines.csv'
} finally {
    $env:PGPASSWORD = $null
}

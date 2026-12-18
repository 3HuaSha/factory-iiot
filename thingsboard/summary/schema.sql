-- VIVA 长期汇总表。
-- ThingsBoard 的原始遥测只保留几天（.env 的 TB_TELEMETRY_TTL_SECONDS），这里把需要长期看的
-- 内容（每班产量、每小时产量、机器状态变化、换单）算出来另存，永久保留，数据量很小。
-- docker-compose 的 summary 服务启动时执行本文件（可重复执行），之后每 5 分钟 call viva.summarize()。
-- 表在单独的 schema "viva" 里，ThingsBoard 升级不会动它；pg_dump 备份会一起带上。

create schema if not exists viva;

-- 设置。改完不用重启，下次汇总生效。
create table if not exists viva.settings (
  name  text primary key,
  value text not null
);
insert into viva.settings (name, value) values
  ('time_zone',         'America/New_York'),  -- 工厂本地时间，用来分班次
  ('device_profiles',   'VIVA板子'),          -- 只汇总这些设备配置下的板子，逗号分隔
  ('meter_wrap',        '65536'),             -- 16 位模次计数器到 65535 后归零
  ('meter_wrap_margin', '10000'),             -- 归零前后差在这个范围内才算归零
  ('meter_max_jump',    '50000')              -- 两次读数之间增加超过这个数，当成读错
on conflict (name) do nothing;

-- 每台机、每个班次、每个工单一行。
-- 班次：1 = 08:00-16:00，2 = 16:00-24:00，3 = 00:00-08:00（本地时间，shift_date 是本地日期）。
create table if not exists viva.shift_production (
  machine          text     not null,
  shift_date       date     not null,
  shift            smallint not null,
  index_           text     not null default '',  -- 当时的工单（扫码 index），没有时为空
  shots            bigint   not null default 0,   -- 模次：模次计数器 C307 的增加量
  pieces           bigint   not null default 0,   -- 产量估算：每次增加量 × 当时穴数（穴数未知时不计）
  cavity           int,                           -- 最后一次的穴数
  meter_first      bigint,                        -- 本行第一次和最后一次读到的模次计数器
  meter_last       bigint,
  cycle_time_sum   double precision not null default 0,  -- 周期时间 T300 的合计和次数，平均值看视图
  cycle_time_count int      not null default 0,
  samples          int      not null default 0,   -- 收到的上报次数（大约每分钟一次），可以看板子在线多久
  first_at         timestamptz,
  last_at          timestamptz,
  primary key (machine, shift_date, shift, index_)
);

-- 每台机每小时一行，画趋势图用。
create table if not exists viva.hourly_production (
  machine    text        not null,
  hour_start timestamptz not null,
  shots      bigint      not null default 0,
  pieces     bigint      not null default 0,
  samples    int         not null default 0,
  primary key (machine, hour_start)
);

-- 机器状态（触摸屏 A73）每次变化一行。停机时长等可以用视图 viva.status_period 算。
create table if not exists viva.status_change (
  machine     text        not null,
  at          timestamptz not null,
  status      text        not null,
  prev_status text,
  primary key (machine, at)
);

-- 工单（扫码 index）每次变化一行。
create table if not exists viva.order_change (
  machine    text        not null,
  at         timestamptz not null,
  index_     text        not null,
  prev_index text,
  qty        text,
  cavity     int,
  primary key (machine, at)
);

-- 以下是汇总程序自己用的。
create table if not exists viva.machine_state (
  machine text primary key,
  last_at timestamptz,
  meter   bigint,                    -- 上次接受的模次计数器
  suspect int not null default 0,    -- 连续可疑读数的次数，连续 3 次才当成计数器被清零
  status  text,
  index_  text,
  cavity  int
);
create table if not exists viva.checkpoint (
  device_id uuid primary key,
  last_ts   bigint not null            -- 已汇总到的 ThingsBoard 时间戳（毫秒）
);
create table if not exists viva.run_log (
  id          bigserial primary key,
  started_at  timestamptz not null,
  finished_at timestamptz,
  samples     int,
  error       text
);

create or replace view viva.shift_production_v as
select machine, shift_date, shift, index_, shots, pieces, cavity,
       case when cycle_time_count > 0 then round((cycle_time_sum / cycle_time_count)::numeric, 2) end as cycle_time_avg,
       meter_first, meter_last, samples, first_at, last_at
from viva.shift_production;

-- 每段状态的开始、结束和时长（分钟）。最后一段没有结束时间。
create or replace view viva.status_period as
select machine, status, at as started_at,
       lead(at) over w as ended_at,
       round((extract(epoch from (lead(at) over w - at)) / 60)::numeric, 1) as minutes
from viva.status_change
window w as (partition by machine order by at);

-- 把上次之后的新遥测汇总进上面的表。整个过程在一个事务里，失败就全部不算，下次重做。
-- 只处理 1 分钟以前的数据，避免读到一次上报只写了一半的情况。
create or replace procedure viva.summarize()
language plpgsql
as $$
declare
  tz        text   := (select value from viva.settings where name = 'time_zone');
  profiles  text[] := string_to_array((select value from viva.settings where name = 'device_profiles'), ',');
  wrap      bigint := (select value::bigint from viva.settings where name = 'meter_wrap');
  wrap_gap  bigint := (select value::bigint from viva.settings where name = 'meter_wrap_margin');
  max_jump  bigint := (select value::bigint from viva.settings where name = 'meter_max_jump');
  upper_ts  bigint := (extract(epoch from now()) * 1000)::bigint - 60000;
  run_id    bigint;
  n         int := 0;
  r         record;
  st        viva.machine_state%rowtype;
  delta     bigint;
  at_ts     timestamptz;
  local_ts  timestamp;
  sh        smallint;
  idx       text;
begin
  insert into viva.run_log (started_at) values (clock_timestamp()) returning id into run_id;
  delete from viva.run_log where started_at < now() - interval '30 days';

  begin
    for r in
      with dev as (
        select d.id from device d join device_profile p on p.id = d.device_profile_id
        where p.name = any (profiles)
      ), keys as (
        select key_id, key from key_dictionary
        where key in ('machine', 'C307', 'A73', 'T300', 'index', 'qty', 'cavity')
      )
      select t.entity_id, t.ts,
        max(coalesce(t.str_v, t.long_v::text)) filter (where k.key = 'machine') as machine,
        max(coalesce(t.long_v, round(t.dbl_v)::bigint,
            case when t.str_v ~ '^\d+$' then t.str_v::bigint end)) filter (where k.key = 'C307') as meter,
        max(coalesce(t.str_v, t.long_v::text, t.dbl_v::text)) filter (where k.key = 'A73') as status,
        max(coalesce(t.dbl_v, t.long_v::double precision,
            case when t.str_v ~ '^\d+(\.\d+)?$' then t.str_v::double precision end)) filter (where k.key = 'T300') as cycle,
        max(coalesce(t.str_v, t.long_v::text, t.dbl_v::text)) filter (where k.key = 'index') as idx,
        max(coalesce(t.str_v, t.long_v::text, t.dbl_v::text)) filter (where k.key = 'qty') as qty,
        max(coalesce(t.long_v, round(t.dbl_v)::bigint,
            case when t.str_v ~ '^\d+$' then t.str_v::bigint end)) filter (where k.key = 'cavity') as cavity
      from dev
      left join viva.checkpoint c on c.device_id = dev.id
      join ts_kv t on t.entity_id = dev.id and t.ts > coalesce(c.last_ts, 0) and t.ts <= upper_ts
      join keys k on k.key_id = t.key
      group by t.entity_id, t.ts
      order by t.entity_id, t.ts
    loop
      continue when r.machine is null or r.machine = '';  -- 未绑定的板子不汇总
      n := n + 1;
      at_ts    := to_timestamp(r.ts / 1000.0);
      local_ts := at_ts at time zone tz;
      sh := case when local_ts::time < time '08:00' then 3
                 when local_ts::time < time '16:00' then 1
                 else 2 end;

      select * into st from viva.machine_state where machine = r.machine;
      if not found then
        insert into viva.machine_state (machine) values (r.machine);
        st := null;
        st.machine := r.machine;
        st.suspect := 0;
      end if;

      -- 模次增加量
      delta := 0;
      if r.meter is not null then
        if st.meter is null then
          st.meter := r.meter;
          st.suspect := 0;
        elsif r.meter >= st.meter and r.meter - st.meter <= max_jump then
          delta := r.meter - st.meter;
          st.meter := r.meter;
          st.suspect := 0;
        elsif r.meter < st.meter and st.meter < wrap and r.meter + wrap - st.meter <= wrap_gap then
          delta := r.meter + wrap - st.meter;  -- 计数器到顶归零
          st.meter := r.meter;
          st.suspect := 0;
        else
          -- 偶尔一次读错就跳过；连续 3 次都这样，说明计数器被清零了，从新值重新算起。
          st.suspect := st.suspect + 1;
          if st.suspect >= 3 then
            st.meter := r.meter;
            st.suspect := 0;
          end if;
        end if;
      end if;

      if r.cavity is not null and r.cavity > 0 then
        st.cavity := r.cavity;
      end if;

      if r.status is not null and r.status is distinct from st.status then
        insert into viva.status_change (machine, at, status, prev_status)
        values (r.machine, at_ts, r.status, st.status)
        on conflict do nothing;
        st.status := r.status;
      end if;

      if r.idx is not null and r.idx <> '' and r.idx is distinct from st.index_ then
        insert into viva.order_change (machine, at, index_, prev_index, qty, cavity)
        values (r.machine, at_ts, r.idx, st.index_, r.qty, st.cavity)
        on conflict do nothing;
        st.index_ := r.idx;
      end if;

      idx := coalesce(st.index_, '');
      insert into viva.shift_production as s
        (machine, shift_date, shift, index_, shots, pieces, cavity, meter_first, meter_last,
         cycle_time_sum, cycle_time_count, samples, first_at, last_at)
      values
        (r.machine, local_ts::date, sh, idx, delta, delta * coalesce(st.cavity, 0), st.cavity,
         r.meter, r.meter, coalesce(r.cycle, 0), case when r.cycle is null then 0 else 1 end, 1, at_ts, at_ts)
      on conflict (machine, shift_date, shift, index_) do update set
        shots            = s.shots + excluded.shots,
        pieces           = s.pieces + excluded.pieces,
        cavity           = coalesce(excluded.cavity, s.cavity),
        meter_first      = coalesce(s.meter_first, excluded.meter_first),
        meter_last       = coalesce(excluded.meter_last, s.meter_last),
        cycle_time_sum   = s.cycle_time_sum + excluded.cycle_time_sum,
        cycle_time_count = s.cycle_time_count + excluded.cycle_time_count,
        samples          = s.samples + 1,
        last_at          = excluded.last_at;

      insert into viva.hourly_production as h (machine, hour_start, shots, pieces, samples)
      values (r.machine, date_trunc('hour', at_ts), delta, delta * coalesce(st.cavity, 0), 1)
      on conflict (machine, hour_start) do update set
        shots   = h.shots + excluded.shots,
        pieces  = h.pieces + excluded.pieces,
        samples = h.samples + 1;

      update viva.machine_state set
        last_at = at_ts, meter = st.meter, suspect = st.suspect,
        status = st.status, index_ = st.index_, cavity = st.cavity
      where machine = r.machine;
    end loop;

    insert into viva.checkpoint (device_id, last_ts)
    select d.id, upper_ts from device d join device_profile p on p.id = d.device_profile_id
    where p.name = any (profiles)
    on conflict (device_id) do update set last_ts = excluded.last_ts;

    update viva.run_log set finished_at = clock_timestamp(), samples = n where id = run_id;
  exception when others then
    update viva.run_log set finished_at = clock_timestamp(), error = sqlerrm where id = run_id;
    raise warning 'viva.summarize failed: %', sqlerrm;
  end;
end;
$$;

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url);
const {parseIcs}=require('./ics-import.cjs');
const {importEvents}=require('./ics-store.cjs');
const calendar=(body)=>`BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}\r\nEND:VCALENDAR`;
const event=(uid,start,end='',extra='')=>`BEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:Bill ${uid}\r\nDTSTART${start}\r\n${end?`DTEND${end}\r\n`:''}${extra}END:VEVENT`;
test('all-day dates keep their literal day and exclusive end, without reminders',()=>{
 for(const zone of ['America/New_York','America/Los_Angeles','Pacific/Kiritimati']){
  const {events,warnings}=parseIcs(calendar(event('one',';VALUE=DATE:20261208',';VALUE=DATE:20261209')),zone);
  assert.deepEqual(warnings,[]);assert.equal(events.length,1);
  assert.equal(events[0].startDate,'2026-12-08');assert.equal(events[0].endDate,'2026-12-09');
  assert.equal(events[0].allDay,true);assert.deepEqual(events[0].reminders,[]);
 }
});
test('missing end defaults to next calendar day across DST, month and year boundaries',()=>{
 for(const [start,end] of [['20270314','2027-03-15'],['20261231','2027-01-01'],['20270228','2027-03-01']]){
 const result=parseIcs(calendar(event(start,`;VALUE=DATE:${start}`)),'America/New_York');
 assert.equal(result.events[0].endDate,end);
 }
});
test('date validation rejects invalid, mixed, zero and reversed date ranges',()=>{
 for(const [start,end] of [['20270230','20270301'],['20261208','20261208'],['20261209','20261208'],['20261208','20261209T120000Z']]){
 const result=parseIcs(calendar(event('bad',`;VALUE=DATE:${start}`,end.includes('T')?`:${end}`:`;VALUE=DATE:${end}`)),'UTC');
 assert.equal(result.events.length,0);assert.equal(result.warnings.length,1);assert.match(result.warnings[0],new RegExp(start));
 }
});
test('timed imports retain timezone, duration and default reminder behavior',()=>{
 const result=parseIcs(calendar(event('time',';TZID=America/New_York:20261208T090000')),'UTC');
 assert.equal(result.events[0].startTime,'2026-12-08T14:00:00.000Z');
 assert.equal(result.events[0].endTime,'2026-12-08T14:30:00.000Z');
 assert.deepEqual(result.events[0].reminders,[15]);assert.equal(result.events[0].allDay,false);
});
test('date-only alarms are explicitly skipped instead of assigning a bill a time',()=>{
 const result=parseIcs(calendar(event('alarm',';VALUE=DATE:20261208','','BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n')),'UTC');
 assert.deepEqual(result.events[0].reminders,[]);assert.match(result.events[0].notices.join(' '),/alerts skipped/);
});
test('selected events persist with date metadata and duplicate UIDs skip on repeat import',async()=>{
 const claims=new Set(),inserts=[];
 const client={async query(sql,args){
 if(sql.startsWith('INSERT INTO calendar_imports')){const key=args.join(':');if(claims.has(key))return {rowCount:0};claims.add(key);return {rowCount:1};}
 if(sql.startsWith('INSERT INTO meetings')){inserts.push(args);return {rows:[{id:inserts.length}]};}
 return {rowCount:1};},release(){}};
 const pool={query:async()=>({}),connect:async()=>client};
 const events=parseIcs(calendar(event('a',';VALUE=DATE:20261208')+'\r\n'+event('b',';VALUE=DATE:20261209')),'UTC').events;
 assert.deepEqual(await importEvents(pool,'owner',[events[1]]),{imported:1,skipped:0});
 assert.equal(inserts[0][0],'owner');assert.equal(inserts[0][11],true);assert.equal(inserts[0][12],'2026-12-09');assert.equal(inserts[0][13],'2026-12-10');
 assert.deepEqual(inserts[0].slice(7,11),[null,null,null,null]);
 assert.deepEqual(await importEvents(pool,'owner',[events[1]]),{imported:0,skipped:1});
 assert.deepEqual(await importEvents(pool,'another-owner',[events[1]]),{imported:1,skipped:0});
});
test('every booking overlap query excludes all-day rows',()=>{
 const source=readFileSync(new URL('../api/index.ts',import.meta.url),'utf8');
 const overlapQueries=source.split('\n').filter(line=>line.includes('FROM meetings WHERE')&&line.includes('start_time <'));
 assert.equal(overlapQueries.length,5);
 for(const query of overlapQueries)assert.match(query,/all_day = FALSE/);
});

"""Fake data for the frontend. Nothing here comes from real logs."""
import json, random, datetime as dt
from pathlib import Path
random.seed(7); out=Path(__file__).parent
now=dt.datetime(2026,12,23,17,0,tzinfo=dt.timezone(dt.timedelta(hours=7)))
iso=lambda d:d.isoformat(timespec='seconds')
S=['MON-A','MON-B','MON-C','MON-D','Lab','repos','Khác']
def tok():
    o=random.randint(600,250000); return dict(input=random.randint(100,20000),output=o,reasoning=0,cache_read=o*random.randint(40,150),cache_write=o*random.randint(2,6))
P=[]; sess=[]
for t,n,f in (('claude',45,(4,20,.2,5)),('opencode',38,(1,5,.1,1.25)),('agy',30,None)):
    g=[]
    for i in range(n):
        last=now-dt.timedelta(minutes=random.randint(5,7*1440)); k=tok() if f else None
        g.append(dict(id=f'{t}:fake-{i:03d}',kind='session',title=f'Phiên thử {t} số {i+1}' if i else 'Phiên có tên rất dài để thử xem khung thông tin có bị tràn chữ hay không nhé',system=random.choice(S),started=iso(last-dt.timedelta(minutes=random.randint(5,400))),last=iso(last),moons=[],tool=t,cwd='~/repos/school/MON-A',model={'claude':'claude-opus-5-6','opencode':'opencode/some-model-free','agy':'gemini-helium-high'}[t],turns=random.randint(3,210),tokens=k,steps=None if f else random.randint(5,140),weight=(k['input']*f[0]+k['output']*f[1]+k['cache_read']*f[2]+k['cache_write']*f[3])/1e6 if f else None,share=None,resume=f'cd ~/repos/school/MON-A && {t} --resume fake-{i:03d}'))
    if f:
        T=sum(x['weight'] for x in g)
        for x in g: x['share']=x['weight']/T
        sess+=sorted(({k:x[k] for k in ('id','tool','title','system','last','turns','weight','share','tokens')} for x in g),key=lambda x:-x['share'])
    P+=g
mem=[dict(name=n,role=r,model=m,state=s) for n,r,m,s in (('api','staff','gemini-helium-high','active'),('scene','intern','freellmapi/auto','active'),('panels','intern','freellmapi/auto','released'),('check','verifier','opus','starting'))]
P.append(dict(id='swarm:0123456789ab',kind='swarm',title='Đội làm thử',system='repos',started=iso(now-dt.timedelta(hours=2)),last=iso(now),moons=mem,board_path='~/repos/x/.swarm/2026-12-23-thu',level='high',posts_count=6))
N=[('Ý tưởng: app nhắc uống nước','gold',None,False,'Làm nhỏ thôi.\n\n- [x] Nghĩ tên\n- [ ] Vẽ màn hình\n- [ ] Thử trên điện thoại'),('Ôn thi MON-A','pink','MON-A',False,'Đọc **chương 3** trước.\n\n| Buổi | Việc |\n|---|---|\n| 1 | Đọc |\n| 2 | Làm bài |'),('Đọc paper về contrastive','cyan','Lab',False,'- [ ] Đọc phần method\n- [ ] Ghi chú'),('Môn mới chưa có phiên','lime','MON-Z',False,'Chỉ có ghi chú, chưa mở phiên nào.'),('Việc đã xong','violet','MON-B',True,'- [x] Xong'),('Thử chèn mã <img src=x onerror=alert(1)>','orange',None,False,'<script>alert(1)</script> không được chạy')]
for i,(t,c,s,d,b) in enumerate(N):
    m=[dict(text=l[6:],done=l[3]=='x') for l in b.splitlines() if l.startswith('- [')]
    P.append(dict(id=f'note:fake-note-{i}',kind='note',title=t,system=s,started=iso(now-dt.timedelta(days=i+1)),last=iso(now-dt.timedelta(hours=i)),moons=m,color=c,done=d,body=b,rev=f'{i:012x}'))
used=sorted({p['system'] for p in P if p['system']}); dump=lambda n,x:(out/n).write_text(json.dumps(x,ensure_ascii=False,indent=1),encoding='utf-8')
dump('universe.json',dict(generated_at=iso(now),range='7d',systems=[dict(id=s,name=s) for s in used],planets=P))
D=[]
for i in range(6,-1,-1):
    e=dict(date=(now-dt.timedelta(days=i)).date().isoformat())
    for t in ('claude','opencode'): e[t]=dict(weight=0 if i==4 else random.uniform(1,30),share=0,messages=0 if i==4 else random.randint(20,600),tokens=tok() if i!=4 else dict(input=0,output=0,reasoning=0,cache_read=0,cache_write=0))
    e['agy']=dict(sessions=random.randint(0,9),steps=random.randint(0,300)); D.append(e)
for t in ('claude','opencode'):
    T=sum(d[t]['weight'] for d in D)
    for d in D: d[t]['share']=d[t]['weight']/T
sy=[dict(system=s,claude_share=sum(x['share'] for x in sess if x['system']==s and x['tool']=='claude'),opencode_share=sum(x['share'] for x in sess if x['system']==s and x['tool']=='opencode'),sessions=sum(p['system']==s and p['kind']=='session' for p in P)) for s in S]
dump('stats.json',dict(range='7d',days=D,sessions=sess,systems=sy,models=[dict(tool='claude',model='claude-opus-5-6',weight=80,share=.8,messages=900),dict(tool='claude',model='claude-sonnet-5-6',weight=20,share=.2,messages=300),dict(tool='opencode',model='opencode/some-model-free',weight=9,share=1,messages=700)],unknown_models=[]))
dump('swarm.json',dict(title='Đội làm thử',level='high',started=iso(now-dt.timedelta(hours=2)),board_path='~/repos/x/.swarm/2026-12-23-thu',members=mem,posts=[dict(seq=i+1,at=iso(now-dt.timedelta(minutes=90-i*12)),**{'from':a},to=b,text=c) for i,(a,b,c) in enumerate((('boss',[],'Brief for api (staff). Full text: briefs/api.md'),('boss',[],'Brief for scene (intern).'),('scene',['api'],'@api trường `share` của agy là null đúng không?'),('api',['scene'],'@scene đúng, agy không có token.'),('scene',['boss'],'[done] @boss xong `web/scene.js`'),('boss',['api'],'@api xem lại #4')))]))
dump('trash.json',dict(items=[dict(id='claude:fake-900',kind='session',title='Phiên đã phá hủy',destroyed_at=iso(now-dt.timedelta(hours=5))),dict(id='note:cu',kind='note',title='Ghi chú cũ',destroyed_at=iso(now-dt.timedelta(days=1)))]))

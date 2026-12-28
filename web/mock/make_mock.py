"""Fake data for the frontend. Nothing here comes from real logs."""
import json, random, datetime as dt
from pathlib import Path
random.seed(7); out=Path(__file__).parent
now=dt.datetime(2026,12,23,17,0,tzinfo=dt.timezone(dt.timedelta(hours=7)))
iso=lambda d:d.isoformat(timespec='seconds')
S=['MON-A','MON-B','MON-C','MON-D','Lab','repos','Other']
def tok():
    o=random.randint(600,250000); return dict(input=random.randint(100,20000),output=o,reasoning=0,cache_read=o*random.randint(40,150),cache_write=o*random.randint(2,6))
P=[]
for t,n,f in (('claude',45,(4,20,.2,5)),('opencode',38,(1,5,.1,1.25)),('agy',30,(1,5,.1,1.25))):
    g=[]
    for i in range(n):
        last=now-dt.timedelta(minutes=random.randint(5,7*1440)); k=tok()
        g.append(dict(id=f'{t}:fake-{i:03d}',kind='session',title=f'Demo {t} session {i+1}' if i else 'A session with a very long name to check that the details panel does not overflow',system=random.choice(S),started=iso(last-dt.timedelta(minutes=random.randint(5,400))),last=iso(last),moons=[],tool=t,cwd='~/repos/school/MON-A',model={'claude':'claude-opus-5-6','opencode':'opencode/some-model-free','agy':'gemini-helium-high'}[t],turns=random.randint(3,210),tokens=k,steps=random.randint(5,140) if t=='agy' else None,weight=(k['input']*f[0]+k['output']*f[1]+k['cache_read']*f[2]+k['cache_write']*f[3])/1e6,share=None))
    T=sum(x['weight'] for x in g)
    for x in g: x['share']=x['weight']/T
    P+=g
mem=[dict(name=n,role=r,model=m,state=s,tool=t) for n,r,m,s,t in (('api','staff','gemini-helium-high','active','agy'),('scene','intern','freellmapi/auto','active','opencode'),('panels','intern','freellmapi/auto','released','opencode'),('check','verifier','opus','starting','claude'))]
P.append(dict(id='swarm:0123456789ab',kind='swarm',title='Demo team',system='repos',started=iso(now-dt.timedelta(hours=2)),last=iso(now),moons=mem,board_path='~/repos/x/.swarm/2026-12-23-demo',level='high',posts_count=7))
for p in P:
    if p['kind']=='session': p['swarm']=None
for i,n in (('agy:fake-000','api'),('opencode:fake-004','scene'),('claude:fake-014','check')): next(p for p in P if p['id']==i)['swarm']=dict(id='swarm:0123456789ab',member=n)
N=[('Idea: a drink-water reminder','gold',None,False,'Keep it small.\n\n- [x] Pick a name\n- [ ] Draw the screen\n- [ ] Try it on a phone'),('Study for MON-A','pink','MON-A',False,'Read **chapter 3** first.\n\n| Day | Work |\n|---|---|\n| 1 | Read |\n| 2 | Exercises |'),('Read the contrastive paper','cyan','Lab',False,'- [ ] Read the method section\n- [ ] Take notes'),('New course without a session','lime','MON-Z',False,'Only a note so far.'),('Finished work','violet','MON-B',True,'- [x] Done'),('Code injection <img src=x onerror=alert(1)>','orange',None,False,'<script>alert(1)</script> must not run')]
for i,(t,c,s,d,b) in enumerate(N):
    m=[dict(text=l[6:],done=l[3]=='x') for l in b.splitlines() if l.startswith('- [')]
    P.append(dict(id=f'note:fake-note-{i}',kind='note',title=t,system=s,started=iso(now-dt.timedelta(days=i+1)),last=iso(now-dt.timedelta(hours=i)),moons=m,color=c,done=d,body=b,rev=f'{i:012x}'))
used=sorted({p['system'] for p in P if p['system']}); dump=lambda n,x:(out/n).write_text(json.dumps(x,ensure_ascii=False,indent=1),encoding='utf-8')
dump('universe.json',dict(generated_at=iso(now),range='7d',systems=[dict(id=s,name=s) for s in used],planets=P))
D=[]; M=dict(claude=['claude-opus-5-6','claude-sonnet-5-6'],opencode=['opencode/some-model-free'],agy=['gemini-helium','gemini-flash'])
for i in range(200,-1,-1):
    if random.random()<.3 and i: continue
    e=dict(date=(now-dt.timedelta(days=i)).date().isoformat(),units=0,tools={})
    for t in random.sample(list(M),random.randint(1,3)):
        T=dict(units=0,tokens=dict.fromkeys(('input','output','reasoning','cache_read','cache_write'),0),models=[])
        for m in M[t]:
            k=tok(); u=(k['input']+5*k['output']+.1*k['cache_read']+1.25*k['cache_write'])/1e6
            T['units']+=u; T['models'].append(dict(model=m,units=u,tokens=sum(k.values())))
            for a in k: T['tokens'][a]+=k[a]
        e['tools'][t]=T; e['units']+=T['units']
    D.append(e)
total=lambda T:sum(T['tokens'].values()) if isinstance(T['tokens'],dict) else T['tokens']
full={t:max(total(e['tools'][t]) for e in D if t in e['tools'])*n for t,n in (('claude',3),('agy',4))}
for e in D:
    for t,T in e['tools'].items():
        for x in [T,*T['models']]: x['used']=total(x)/full[t] if t in full else None
dump('stats.json',dict(today=now.date().isoformat(),week={t:dict(percent=p,resets=iso(now+dt.timedelta(days=d,hours=3)),seen=iso(now),week_tokens=full[t]) for t,p,d in (('claude',42,3),('agy',8,5))},days=D,unknown_models=[]))
C=[]
for i in range(60):
    a=iso(now-dt.timedelta(minutes=600-i*9)); C.append(dict(role='user',at=a,text=f'Demo question {i+1}'))
    if i%2: C.append(dict(role='tools',at=a,tools=dict(Bash=random.randint(1,9),Read=2)))
    C.append(dict(role='assistant',at=a,text=f'Answer **{i+1}**.\n\n- First point\n- Second point\n\n```sh\necho {i+1}\n```' if i%5 else 'A very long answer to try the show-more button. '*60))
dump('conversation.json',C)
dump('swarm.json',dict(live=dict(seq=7,status='seen',seen_by=['api'],working=['api']),title='Demo team',level='high',started=iso(now-dt.timedelta(hours=2)),board_path='~/repos/x/.swarm/2026-12-23-demo',members=mem,posts=[dict(seq=i+1,at=iso(now-dt.timedelta(minutes=90-i*12)),**{'from':a},to=b,text=c) for i,(a,b,c) in enumerate((('boss',[],'Brief for api (staff). Full text: briefs/api.md'),('boss',[],'Brief for scene (intern).'),('scene',['api'],'@api can `share` be null for agy?'),('api',['scene'],'@scene yes, when the log has no tokens.'),('scene',['boss'],'[done] @boss finished `web/scene.js`'),('boss',['api'],'@api look at #4 again'),('user',['api'],'@api keep the labels short, please')))]))
dump('trash.json',dict(items=[dict(id='claude:fake-900',kind='session',title='A destroyed session',destroyed_at=iso(now-dt.timedelta(hours=5)))]))

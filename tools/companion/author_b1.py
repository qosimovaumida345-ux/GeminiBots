"""Run from the repo root on the approved B1 snapshot in a separate Blender process."""
import bpy as b
from pathlib import Path
from math import exp, cos, sin, pi
from mathutils import Vector

root = Path.cwd()
blend = root / "assets/auto/B1-AUTO.blend"
glb = root / "apps/desktop/public/companions/B1-AUTO.glb"
assert not blend.exists() and not glb.exists()
for path in (blend, glb):
    path.parent.mkdir(parents=True, exist_ok=True)
body = b.data.objects['B1']
assert len(body.data.vertices) == 61959 and not body.vertex_groups
if b.context.object and b.context.object.mode != 'OBJECT':
    b.ops.object.mode_set(mode='OBJECT')
b.ops.object.select_all(action='DESELECT')
body.select_set(True)
b.context.view_layer.objects.active = body
b.ops.object.transform_apply(location=True, rotation=True, scale=True)
b.ops.object.armature_add(enter_editmode=True, location=(0,0,0))
arm = b.context.object
arm.name = 'AUTO'
bones = arm.data.edit_bones
bones.remove(bones[0])
def bone(name, start, end, parent=None):
    a = bones.new(name)
    a.head, a.tail = start, end
    if parent:
        a.parent = bones[parent]
    return a
bone('Root',(0,0,0),(0,0,.15))
bone('Hips',(0,0,.88),(0,0,1.01),'Root')
bone('Spine',(0,0,1.01),(0,0,1.18),'Hips')
bone('Chest',(0,0,1.18),(0,0,1.37),'Spine')
bone('Neck',(0,0,1.37),(0,0,1.46),'Chest')
bone('Head',(0,0,1.46),(0,0,1.71),'Neck')
digits = ['Thumb','Index','Middle','Ring','Little']
sides = [(1,'.L'),(-1,'.R')]
for s,t in sides:
    for name,start,end,parent in [
        ('Shoulder',(.025,0,1.34),(.154,.016,1.36),'Chest'),
        ('Arm',(.154,.016,1.36),(.354,.028,1.367),'Shoulder'+t),
        ('Forearm',(.354,.028,1.367),(.54,.026,1.367),'Arm'+t),
        ('Hand',(.54,.026,1.367),(.599,.026,1.367),'Forearm'+t),
        ('Thigh',(.082,0,.935),(.087,-.012,.505),'Hips'),
        ('Shin',(.087,-.012,.505),(.088,.025,.106),'Thigh'+t),
        ('Foot',(.088,.025,.106),(.088,-.081,.042),'Shin'+t),
        ('Toes',(.088,-.081,.042),(.088,-.143,.032),'Foot'+t),
        ('Braid',(.129,.032,1.51),(.163,-.032,1.315),'Head'),
        ('BraidTip',(.163,-.032,1.315),(.201,-.035,1.124),'Braid'+t),
        ('Hem',(.102,-.07,.985),(.17,0,.838),'Hips')]:
        bone(name+t,(s*start[0],*start[1:]),(s*end[0],*end[1:]),parent)
    for j,d in enumerate(digits):
        p = 'Hand'+t
        for i in range(3):
            def joint(k):
                return (s*(.565+.012*k),-.001-.008*k,1.354-.011*k) if not j else (s*(.595+[0,.021,.024,.022,.017][j]*k),-.012+.019*j,1.366)
            name = d+str(i+1)+t
            bone(name,joint(i),joint(i+1),p)
            p = name
b.ops.object.mode_set(mode='OBJECT')
arm.show_in_front = True
groups = {a.name:body.vertex_groups.new(name=a.name) for a in arm.data.bones}
def smooth(x):
    v=max(0,min(1,x))
    return v*v*(3-2*v)
def chain(v, base, *steps):
    for joint, width, name in steps:
        if v < joint-width: break
        if v < joint+width:
            k=smooth((v-joint+width)/(2*width))
            return {base:1-k,name:k}
        base=name
    return {base:1}
from collections import defaultdict
def components(me):
    adj=defaultdict(set)
    pos={}
    for v in me.vertices:
        k=tuple(round(a,5) for a in v.co)
        if k in pos:adj[pos[k]].add(v.index);adj[v.index].add(pos[k])
        else:pos[k]=v.index
    for e in me.edges:
        i,j=e.vertices;adj[i].add(j);adj[j].add(i)
    seen=set()
    for v in me.vertices:
        if v.index not in seen:
            part=set();stack=[v.index]
            while stack:
                i=stack.pop()
                if i in part:continue
                part.add(i);stack.extend(adj[i]-part)
            seen.update(part)
            yield part

# Only bind secondary joints to their own connected fabric or hair island.
islands={min(p):p for p in components(body.data)}
skirt=islands[43867]
hair=islands[0]
def weights(x,y,z,index):
    t='.L' if x>=0 else '.R'
    x=abs(x)
    if index in skirt:
        lift=smooth((1.026-z)/.14)*smooth((.065-y)/.15)
        return {'Hem'+t:lift,'Hips':1-lift}
    if index in hair:
        if x>.10 and z<1.51:
            return chain(z,'BraidTip'+t,(1.308,.067,'Braid'+t),(1.467,.046,'Head'))
        return {'Head':1}
    if z<.99:
        if z<.11:
            return chain(-y,'Foot'+t,(.079,.024,'Toes'+t))
        return chain(z,'Foot'+t,(.12,.046,'Shin'+t),(.51,.074,'Thigh'+t),(.922,.075,'Hips'))
    if x>.55 and z>1.29:
        j=0 if z<1.345 and x<.616 else max(1,min(4,round((y+.012)/.019)))
        d=digits[j]
        start=.567 if not j else .595
        step=[.012,.021,.024,.022,.017][j]
        return chain(x,'Hand'+t,*[(start+i*step,.008,d+str(i+1)+t) for i in range(3)])
    if x>.138 and 1.295<z<1.431 and (x>.239 or -.017<y<.089):
        return chain(x,'Chest',(.133,.032,'Shoulder'+t),(.171,.032,'Arm'+t),(.354,.043,'Forearm'+t),(.54,.024,'Hand'+t))
    return chain(z,'Hips',(1.019,.07,'Spine'),(1.184,.082,'Chest'),(1.37,.046,'Neck'),(1.446,.032,'Head'))
# Share influences at coincident UV seam vertices.
cache={}
for v in body.data.vertices:
    key=tuple(round(c,5) for c in v.co)
    if key not in cache: cache[key]=weights(*key,v.index)
    for name,w in cache[key].items():
        if w>0: groups[name].add([v.index],w,'REPLACE')
body.parent=arm
body.modifiers.new('AUTO skin','ARMATURE').object=arm
body.shape_key_add(name='Basis')
# B1 has painted facial features. Deform the surface in small, localized
# regions to preserve its original UVs. No floating replacement eyeballs.
facial=[(v.index,*v.co) for v in body.data.vertices if v.index not in hair and v.co.z>1.437 and v.co.z<1.635 and v.co.y<-.05 and abs(v.co.x)<.089]
def face(name, blink=0, dx=0, dz=0, opening=0, width=0, smile=0, brow=0, side=0):
    key=body.shape_key_add(name=name,from_mix=False)
    for i,x,y,z in facial:
        if side*x<0: continue
        def mask(cx,cz,sx,sz):
            return exp(-(((abs(x)-cx)/sx)**2+((z-cz)/sz)**2))*smooth((-y-.05)/.026)
        eye=mask(.045,1.55,.020,.018)
        lid=smooth((.041-abs(abs(x)-.045))/.015)*smooth((.038-abs(z-1.55))/.015)*smooth((-y-.048)/.018)
        lip=mask(0,1.49,.021,.013)
        u=dx*eye+width*x*lip
        v=eye*dz-lid*blink*(z-1.548+.003*(1-((abs(x)-.045)/.029)**2))*.97+brow*mask(.052,1.593,.024,.01)
        v+=lip*(opening*(z-1.49)+smile*abs(x)*.58)
        key.data[i].co+=Vector((u,0,v))
for s,t in sides:
    face('Blink'+t,blink=1,side=s)
    face('LookLeft'+t,dx=.004,side=s)
    face('LookRight'+t,dx=-.004,side=s)
    face('LookUp'+t,dz=.003,side=s)
    face('LookDown'+t,dz=-.003,side=s)
for name,op,w in [('A',1.55,.08),('I',.35,.58),('U',.57,-.42),('E',.82,.4),('O',1.23,-.31)]:
    face(name,opening=op,width=w)
for name,smile,brow,blink,op in [
 ('Happy',.86,.003,.16,0),('Laugh',1,.005,.79,.8),('Shy',.48,-.002,.27,0),
 ('Calm',.14,0,.12,0),('Curious',.2,.007,0,.13),('Confused',-.23,.005,.16,.1),
 ('Thinking',-.08,-.003,.2,0),('Listening',.19,.003,0,0),('Sad',-.85,.002,.3,0),
 ('Surprised',0,.008,0,1.1),('Worried',-.49,.005,.1,.23),('Frustrated',-.6,-.005,.24,.12),
 ('Determined',.04,-.004,.14,0),('Delighted',1,.004,.32,.32),('Relaxed',.3,0,.2,0),('Sleep',0,0,1,0)]:
    face(name,smile=smile,brow=brow,blink=blink,opening=op)
# Bind-space T pose remains editable. Use parent-space joint rotations in
# Blender world axes for portable keyframes, keeping the rest transforms.
from mathutils import Euler
scene=b.context.scene
scene.render.fps=30
scene.frame_start=1
scene.frame_end=61
for name in ['Idle','Wave','Nod','Shake','Celebrate','Reach','Point','Stretch','Walk','Run','Sit','Crouch','Jump','Sleep','Think','Listen','Speak','PickedUp','Land','Turn','Wake','Stand','CrossLegs']:
    arm.animation_data_create()
    act=b.data.actions.new(name)
    arm.animation_data.action=act
    for f in range(1,62,5):
        phase=(f-1)/60
        wave=sin(phase*pi*2)
        k=sin(pi*phase)**2
        pose={'Chest':(.018*wave,0,0),'Head':(0,0,.035*wave)}
        height=0
        for s,t in sides:
            run=name=='Run'
            step=wave*s*(.62 if run else .38) if name in ('Walk','Run') else 0
            armDrop=1.28
            if name in ("Sit","Stand","CrossLegs"): armDrop=1.32
            reach=0
            bend=.13
            if name in ('Stretch','Celebrate'): armDrop-=k*2.38
            if name=='PickedUp': armDrop=.82+.1*s*wave
            if name in ('Point','Reach','Wave') and s<0:
                armDrop-=1.15*k
                reach=(.45 if name=="Wave" else 1.28)*k
                if name=='Wave': bend+=k*(1.59+.22*sin(phase*6*pi))
            if name=='Think' and s<0: bend=1.68;armDrop=1.05;reach=.71
            if name=='Speak':bend+=.4+.31*wave*s
            pose['Arm'+t]=(step,armDrop*s,-s*reach)
            pose['Forearm'+t]=(0,-s*bend,-s*.12)
            hip,knee=step,0
            toe=0
            if name in ('Walk','Run'):
                knee=max(0,-s*cos(phase*pi*2))*(.92 if run else .54)
                hip-=knee*.49
                height=.83*(cos(step)-1)+.026*abs(step)
            if name in ('Sit','CrossLegs','Stand'):
                a=smooth(1-phase) if name=='Stand' else 1
                hip=-1.49*a
                knee=(1.47+.31*s*wave)*a
                toe=(.24+.12*s*wave)*a
                height=-.367*a
                if name=='Stand':
                    height=.398*(cos(hip)-1)
                    pose['Chest']=(-.23*k,0,0)
            if name in ('Crouch','Land','Jump'):
                a=k if name!='Jump' else sin(phase*2*pi)**4
                hip=-a*(.44 if name=='Land' else .76)
                knee=-2*hip
                height=.83*(cos(hip)-1)+.049*sin(hip)+(.145*k if name=='Jump' else 0)
                pose['Chest']=(-.19*a,0,0)
            pose['Thigh'+t]=(hip,0,0)
            pose['Shin'+t]=(knee,0,0)
            pose['Foot'+t]=(toe-hip-knee,0,0)
            if name=='CrossLegs':
                down=Vector((0,0,-1))
                thigh=down.rotation_difference(Vector((.60*s,-.78,-.16)))
                lower=down.rotation_difference(Vector((-.95*s,-.24,-.23-.14*s)))
                pose['Thigh'+t]=thigh.to_euler()
                pose['Shin'+t]=(thigh.inverted()@lower).to_euler()
                pose['Foot'+t]=(.32,0,0)
            pose['Braid'+t]=(.04*wave,.02*s*wave,0)
            pose['BraidTip'+t]=(.06*sin(phase*pi*2-.5),0,0)
            pose['Hem'+t]=(min(0,hip)*.62,0,0)
            for j,d in enumerate(digits):
                grip=.4*k if name in ('Reach','PickedUp','Celebrate') and (j!=1 or name!='Point') else .07
                for n in range(1,4): pose[d+str(n)+t]=(0,s*grip,0)
        if name=='Nod':pose['Head']=(.21*wave,0,0)
        if name=='Shake':pose['Head']=(0,0,.32*wave)
        if name=='Listen':pose['Head']=(0,.11,.04*wave)
        if name in ('Sleep','Wake'):pose['Head']=(.32*(1-phase if name=='Wake' else 1),0,0)
        pose['Root']=(0,0,pi*phase if name=='Turn' else 0)
        for joint,angles in pose.items():
            p=arm.pose.bones[joint]
            q=p.bone.matrix_local.to_quaternion()
            p.rotation_quaternion=q.inverted()@Euler(angles).to_quaternion()@q
            p.keyframe_insert(data_path='rotation_quaternion',frame=f)
        p=arm.pose.bones['Root']
        p.location=p.bone.matrix_local.to_quaternion().inverted()@Vector((0,0,height))
        p.keyframe_insert(data_path='location',frame=f)
    act.use_fake_user=True
    arm.animation_data.action=None
arm.animation_data.action=b.data.actions['Idle']
scene.frame_set(1)
body.select_set(True)
b.context.view_layer.objects.active=arm
b.ops.wm.save_as_mainfile(filepath=str(blend),compress=True)
# Export an unlit base color matching B1's original emission shader.
mat=body.active_material.copy()
body.active_material=mat
nodes=mat.node_tree.nodes
tex=next(n for n in nodes if n.type=='TEX_IMAGE')
out=next(n for n in nodes if n.type=='OUTPUT_MATERIAL')
mat.node_tree.links.new(tex.outputs['Color'],out.inputs['Surface'])
b.ops.export_scene.gltf(filepath=str(glb),use_selection=True,export_format='GLB',
    export_animation_mode='ACTIONS',export_skins=True,export_morph=True,export_morph_normal=False,
    export_frame_step=3,export_force_sampling=True,export_yup=True)
print('AUTO export',blend,glb,glb.stat().st_size,len(arm.data.bones),len(body.data.shape_keys.key_blocks),len(b.data.actions))

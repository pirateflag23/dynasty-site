import cv2,numpy as np
q=np.load('turf.npy');rng=np.random.default_rng(3)
Y,X=np.mgrid[0:1350,0:1080]
base=np.array([30,18,120],'f')/255 # scarlet paint, BGR
L=np.clip((q-1)*1.5+1,.25,2)
light=1.25-1.0*np.clip(np.hypot((X-560)/900,(Y-640)/1000),0,1.1)
img=base*L[...,None]
t=cv2.imread('j1.png',-1)[...,3].astype('f')/255
n=cv2.GaussianBlur(rng.normal(size=t.shape).astype('f'),(0,0),1.6);n/=n.std()
t=cv2.remap(t,(X+n*1.6).astype('f'),(Y+n*2.4).astype('f'),cv2.INTER_LINEAR);t=cv2.GaussianBlur(t,(0,0),.8)
t*=np.clip(.8+ (q-.72)*1.1,.45,1)
img=img*(1-t[...,None])+np.array([.9,.92,.93])*np.clip(L,.55,1.12)[...,None]*t[...,None]
img*=light[...,None]
p=cv2.imread('p_j.png',-1).astype('f');p=cv2.resize(p,None,fx=.8,fy=.8,interpolation=cv2.INTER_AREA);a=p[...,3]/255;ox,oy=(190,398)
cv=np.zeros((1350,1080,4),'f');h,w=a.shape;print(p.shape)
hh=min(h,1350-oy);ww=min(w,1080-ox);cv[oy:oy+hh,ox:ox+ww]=p[:hh,:ww];pa=cv[...,3]/255
ys=np.where(pa.max(1)>.5)[0];fy=ys.max()-40
M=np.array([[1,-.62,.62*fy],[0,.5,fy*.5+20]],'f');M=np.array([[1,-.7,.7*fy],[0,.42,fy*.58]],'f')
sh=cv2.GaussianBlur(cv2.warpAffine(pa,M,(1080,1350)),(0,0),9);img*=(1-.72*sh)[...,None]
c=cv[...,:3]/255
img=img*(1-pa[...,None])+c*pa[...,None]
g=np.clip((Y-900)/330,0,1)**1.2*.8;g=np.maximum(g,np.clip((260-Y)/260,0,1)*.6);img*=(1-g*(1-pa*.55))[...,None]
o=cv2.imread('j2.png',-1).astype('f')/255
img=img*(1-o[...,3:])+o[...,:3]*o[...,3:]
cv2.imwrite('Bo_Jackson_Rushing.png',(np.clip(img,0,1)*255).astype('u1'))

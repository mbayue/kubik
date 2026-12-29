export const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID % 2, gl_VertexID / 2) * 4.0 - 1.0;
  gl_Position = vec4(p, 0, 1);
}`;

/**
 * Draws a harbor picture as dots. `uTones` packs four full-size gray pictures
 * in a square: day and dusk on top, night and a mask of land, water and sky
 * below. `uHour` runs from 0 (day) over 1 (dusk) to 2 (night). Dots are two
 * screen pixels wide on sharp screens and one on ordinary ones.
 */
export const FRAGMENT_SHADER = `#version 300 es
precision highp float;out vec4 o;uniform sampler2D uTones,uNoise;uniform vec2 uSize;uniform float uScale,uTime,uHour,uReveal,uHorizon,uLampMode,uAspect,uUnit,uBigDots;uniform vec4 uCrop,uBoat,uMoon,uSun,uQuiet;uniform vec2 uLamp;uniform vec3 uLight,uDark,uFlag;
float h1(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float n2(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h1(i),h1(i+vec2(1,0)),f.x),mix(h1(i+vec2(0,1)),h1(i+vec2(1,1)),f.x),f.y);}
float tile(vec2 u,vec2 q){return texture(uTones,(clamp(u,.0015,.9985)+q)*.5).r;}
float tri(vec2 p,vec2 a,vec2 b,vec2 c){vec2 e0=b-a,e1=c-b,e2=a-c;float s=sign(e0.x*e2.y-e0.y*e2.x);vec3 d=vec3(dot(p-a,vec2(e0.y,-e0.x))/length(e0),dot(p-b,vec2(e1.y,-e1.x))/length(e1),dot(p-c,vec2(e2.y,-e2.x))/length(e2))*s;return min(d.x,min(d.y,d.z));}
void main(){vec2 p=vec2(gl_FragCoord.x,uSize.y*uScale-gl_FragCoord.y)/uScale;float cp=(uScale>1.4||uBigDots>.5?2.:1.)/uScale; vec2 c=floor(p/cp),q=(c+.5)*cp;vec2 u=uCrop.xy+p/uSize*uCrop.zw,v=uCrop.xy+q/uSize*uCrop.zw;
 float nt=smoothstep(1.35,1.65,uHour),du=1.-abs(uHour-1.);
 float t=uHour<1.?mix(tile(v,vec2(0,0)),tile(v,vec2(1,0)),uHour):mix(tile(v,vec2(1,0)),tile(v,vec2(0,1)),uHour-1.);
 u=v;float mk=tile(v,vec2(1,1));bool sky=mk>.85,sea=mk<.45&&u.y>uHorizon;
 float bn=texelFetch(uNoise,ivec2(mod(c,64.)),0).r;float l=0.;
 vec2 w=vec2((u.x-.5)*uAspect,u.y-uHorizon);vec2 qd=max(max(uQuiet.xy-q,q-uQuiet.zw),0.);float open_=uQuiet.z>0.?smoothstep(6.,70.,length(qd)):1.; // keeps light and haze off the text
 if(sky){l=1.-nt;
  // shading behind the town, so its pale walls stand out from the sky
  if(nt<.5)l=min(l,step(bn,mix(1.,t,open_*smoothstep(0.,70.,q.y))+.004));
  // evening haze at the horizon
  float hd=(uHorizon-v.y);float haze=open_*du*.5*smoothstep(.17,.0,hd);l=min(l,step(bn,1.-haze));l=mix(l,0.,step(.5,nt));
  if(nt>.5){vec2 sc=floor(p/26.);float h=h1(sc+4.);if(h>.80&&open_>.5){vec2 d=abs(p-(sc+vec2(h1(sc+1.),h1(sc+2.))*.7+.15)*26.);float tw=.7+.5*sin(uTime*1.3+h*90.);float r=h>.965?2.6*tw:.75;l=max(l,step(h>.965?d.x*d.y*3.+max(d.x,d.y)*.55:max(d.x,d.y),h>.965?r*.6:r));}}
  if(uMoon.z>0.&&nt>.5){vec2 d=(u-uMoon.xy)*vec2(uAspect,1.);if(length(d)<uMoon.z)l=1.;}
  if(uLampMode>0.&&nt>.5){vec2 d=(q-(uLamp-uCrop.xy)/uCrop.zw*uSize)/uUnit;float r=length(d),a=atan(d.y,d.x);for(int i=0;i<2;i++){float g=uTime*.32+float(i)*3.14159+.35;float da=abs(atan(sin(a-g),cos(a-g)));float b=step(uLampMode,1.5)*open_*smoothstep(.13,.10,da)*mix(.85,.12,smoothstep(20.,640.,r));l=max(l,step(bn+.02,b));}l=max(l,step(bn+.02,.55*exp(-r*r/900.)));}
 }else if(sea){
  // water: dense dots, broken by ripples that get finer towards the horizon and by whatever is reflected
  float refl=smoothstep(.06,.40,mk),dep=w.y+.03;vec2 g=vec2(w.x/dep*3.2+uTime*.05,log(dep)*22.);float s=n2(g+vec2(0.,uTime*.12))*.6+n2(g*vec2(2.1,2.3)+vec2(uTime*.09,7.))*.4;
  float col=0.;if(uMoon.z>0.)col=max(col,nt*smoothstep(uMoon.z*(1.05+w.y*2.4),0.,abs(u.x-uMoon.x)*uAspect));if(uSun.z>0.)col=max(col,(1.-nt)*du*smoothstep(uSun.z*(1.+w.y*2.),0.,abs(u.x-uSun.x)*uAspect));
  float rip=smoothstep(.50,.80,s);float t2=mix(.10,.0,nt)+rip*mix(.34,.16,nt)+refl*mix(.30,.12,nt)*(.55+.9*s)+col*smoothstep(.34,.62,s)*.85+.10*(1.-nt)*exp(-w.y*14.);l=step(bn*.97+.02,t2);
 }else l=t<.075?0.:t>.96?1.:step(bn*.97+.02,t);
 vec3 col=mix(uDark,uLight,l);
 if(sky&&uSun.z>0.&&uHour>.12&&uHour<1.6){vec2 d=(u-vec2(uSun.x,mix(uSun.y-.34,uSun.y,smoothstep(.1,1.,uHour))+max(0.,uHour-1.)*.5))*vec2(uAspect,1.);if(length(d)<uSun.z)col=uFlag;}
 if(uBoat.w>0.){vec2 b=(q-uBoat.xy)/uBoat.z;float e=.3*cp/uBoat.z;b.y+=sin(uTime*1.6)*.015;float a=.035*sin(uTime*1.2);b=mat2(1.,-a,a,1.)*b;float lw=1.5/uBoat.z;
  float s1=tri(b,vec2(-.03,-1.30),vec2(-.03,-.20),vec2(-.56,-.20)),s2=tri(b,vec2(.05,-1.14),vec2(.05,-.20),vec2(.47,-.20));float sl=max(s1,s2);
  float hull=min(min(b.y+.14,.10-b.y),.56-max(b.y+.14,0.)*.95-abs(b.x-.02));
  if(b.y>.08&&b.y<.62){float rr=n2(vec2(b.x*3.,b.y*26.+uTime*1.5));if(abs(b.x)<.46-b.y*.35&&rr>.42)col=mix(uLight,uDark,.0+nt*.0);}
  vec3 line=nt>.5?uLight:uDark;vec3 sail=nt>.5?mix(uLight,uDark,step(s2,s1)*step(bn,.45)):mix(uLight,uDark,step(s1,s2)*step(bn,.32));
  col=mix(col,uDark,smoothstep(-lw-e,-lw,sl));col=mix(col,sail,smoothstep(0.,e,sl));
  float mast=min(.018-abs(b.x-.01),min(b.y+1.44,-.1-b.y));col=mix(col,line,smoothstep(-e,0.,mast));
  col=mix(col,uLight,smoothstep(-lw*1.3-e,-lw*1.3,hull));col=mix(col,uDark,smoothstep(0.,e,hull));col=mix(col,uLight,smoothstep(0.,e,min(hull,min(b.y+.105,-.06-b.y))));
  float fl=min(min(b.y+1.44,-1.26-b.y),min(b.x-.02,.30-.03*sin(uTime*6.+b.y*9.)-b.x));col=mix(col,uFlag,smoothstep(0.,e,fl));}
 // the picture prints itself from left to right
 float fr=uReveal*1.5-p.x/uSize.x-h1(c+7.)*.34;if(fr<.06)col=nt>.5?uDark:uLight;
 o=vec4(col,1.);}`;

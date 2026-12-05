export interface Complex {
  real: Float64Array;
  imaginary: Float64Array;
}

export function powerOfTwo(value: number): number {
  return 2 ** Math.ceil(Math.log2(Math.max(1,value)));
}

export function fft(real: Float64Array, imaginary: Float64Array, inverse = false): void {
  const length = real.length;
  if (length < 1 || (length & (length-1)) !== 0 || imaginary.length !== length) {
    throw new RangeError('FFT 长度不匹配');
  }
  for (let i=1, j=0; i<length; i++) {
    let bit = length >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (j > i) {
      [real[i], real[j]] = [real[j], real[i]];
      [imaginary[i], imaginary[j]] = [imaginary[j], imaginary[i]];
    }
  }
  for (let width=2; width<=length; width*=2) {
    const theta = (inverse ? 2 : -2) * Math.PI / width;
    const stepReal = Math.cos(theta);
    const stepImag = Math.sin(theta);
    const half = width/2;
    for (let block=0; block<length; block+=width) {
      let wr=1, wi=0;
      for (let j=0; j<half; j++) {
        const a=block+j, b=block+j+half;
        const br=real[b]*wr-imaginary[b]*wi;
        const bi=real[b]*wi+imaginary[b]*wr;
        real[b]=real[a]-br;
        imaginary[b]=imaginary[a]-bi;
        real[a]+=br;
        imaginary[a]+=bi;
        [wr,wi]=[wr*stepReal-wi*stepImag,wr*stepImag+wi*stepReal];
      }
    }
  }
  if (inverse) {
    for (let i=0; i<length; i++) {
      real[i] /= length;
      imaginary[i] /= length;
    }
  }
}

export function hanning(length:number): Float64Array {
  if (length<2) return new Float64Array(length).fill(1);
  return Float64Array.from({length},(_,i)=>.5-.5*Math.cos(2*Math.PI*i/(length-1)));
}

export function transformed(values:ArrayLike<number>, length=powerOfTwo(values.length)): Complex {
  const real = new Float64Array(length);
  const imaginary = new Float64Array(length);
  if (length<values.length) throw new RangeError('变换长度小于输入');
  real.set(values);
  fft(real,imaginary);
  return {real,imaginary};
}

export function crossSpectrum(left:Complex,right:Complex,rate:number,low:number,high:number,
                              whitening:number):Complex {
  const length=left.real.length;
  const real=new Float64Array(length), imaginary=new Float64Array(length);
  let strongest=0;
  for(let i=0;i<length;i++) {
    const frequency=Math.min(i,length-i)*rate/length;
    if(frequency<low || frequency>high) continue;
    const a=left.real[i], b=left.imaginary[i], c=right.real[i], d=right.imaginary[i];
    real[i]=a*c+b*d;
    imaginary[i]=a*d-b*c;
    strongest=Math.max(strongest,Math.hypot(real[i],imaginary[i]));
  }
  if(strongest===0) return {real,imaginary};
  const minimum=strongest*1e-5;
  for(let i=0;i<length;i++) {
    const strength=Math.hypot(real[i],imaginary[i]);
    if(strength<minimum) {
      real[i]=0;
      imaginary[i]=0;
    } else {
      const scale=strength**whitening;
      real[i]/=scale;
      imaginary[i]/=scale;
    }
  }
  fft(real,imaginary,true);
  return {real,imaginary};
}

export interface Band {
  bandEnergy:number;
  totalEnergy:number;
  concentration:number;
  center:number|null;
  peakHz:number|null;
  widthHz:number|null;
}

export function bandStatistics(values: Float64Array, mask: Uint8Array, weights:Float64Array,
                               rate:number, low:number, high:number, mean:number):Band {
  const size=values.length;
  const window=new Float64Array(size);
  let norm=0;
  for(let i=0;i<size;i++) {
    if (!mask[i]) continue;
    const weight=weights[i];
    window[i]=(values[i]-mean)*weight;
    norm+=weight*weight;
  }
  if(norm===0) return {bandEnergy:0,totalEnergy:0,concentration:0,center:null,peakHz:null,widthHz:null};
  const {real,imaginary}=transformed(window,size);
  let total=0,band=0,first=0,second=0,peak=0,peakHz:number|null=null;
  for(let i=1;i<=size/2;i++) {
    const f=i*rate/size;
    const power=(real[i]**2+imaginary[i]**2)*(i===size/2 ? 1:2);
    total+=power;
    if(f<low || f>high) continue;
    band+=power;
    first+=f*power;
    second+=f*f*power;
    if(power>peak) {
      peak=power;
      peakHz=f;
    }
  }
  const center=band ? first/band : null;
  return {
    bandEnergy:band/(size*norm),
    totalEnergy:total/(size*norm),
    concentration:total ? Math.min(1,band/total):0,
    center,
    peakHz,
    widthHz:center===null ? null : Math.sqrt(Math.max(0,second/band-center*center)),
  };
}

export function quantile(values: readonly number[], fraction: number):number {
  if (!values.length) return 0;
  const sorted=[...values].sort((a,b)=>a-b);
  const x=fraction*(sorted.length-1);
  const i=Math.floor(x);
  return sorted[i]+(x-i)*(sorted[Math.ceil(x)]-sorted[i]);
}

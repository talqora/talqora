// 文件上传工具函数与类型定义

// crypto-js 是一个纯 JavaScript 实现的加密库
// 支持多种加密算法：哈希加密：MD5、SHA1、SHA256  对称加密： AES、DES 等
// 可以在浏览器和 Node.js 环境中使用
import CryptoJS from 'crypto-js';

// 单个文件的结构
export interface FileItem {
  id: string;                // 文件唯一ID（前端生成）
  file: File;                // 原生File对象
  name: string;              // 文件名
  size: number;              // 文件大小（字节）
  type: string;              // MIME类型
  status: 'waiting' | 'uploading' | 'success' | 'error' | 'paused'; // 当前状态
  progress: number;          // 上传进度（0-100）
  url?: string;              // 上传成功后返回的文件URL
  md5?: string;              // 文件MD5（用于秒传）
  error?: string;            // 错误信息
  preview?: string;          // 本地预览 objectURL（图片）
}

// 上传配置项类型
export interface UploadConfig {
  chunkSize: number;         // 分片大小，单位字节，默认5MB
  concurrent: number;        // 并发上传分片数
  maxRetries: number;        // 最大重试次数
  allowedTypes?: string[];   // 允许的文件类型
  maxSize?: number;          // 最大文件大小（字节）
  compress?: boolean;        // 是否对图片进行压缩
  quality?: number;          // 压缩质量（0-100）
}


// 默认上传配置
export const defaultConfig: UploadConfig = {
  chunkSize: 5 * 1024 * 1024, // 5MB，适合大多数场景
  concurrent: 3,              // 默认3个分片并发上传
  maxRetries: 3,              // 默认每个分片最多重试3次
  maxSize: 100 * 1024 * 1024, // 100MB最大文件
  compress: false,            // 默认不压缩
  quality: 80                 // 默认压缩质量80
};

// 计算文件的MD5值（用于秒传）
// 分片增量计算：大文件不再一次性读入内存（100MB 原实现会生成等量 ArrayBuffer + WordArray 副本）
export const calculateFileMD5 = async (file: File): Promise<string> => {
  const sliceSize = 2 * 1024 * 1024;
  const hasher = CryptoJS.algo.MD5.create();
  for (let start = 0; start < file.size; start += sliceSize) {
    const buffer = await file.slice(start, Math.min(start + sliceSize, file.size)).arrayBuffer();
    hasher.update(CryptoJS.lib.WordArray.create(buffer));
  }
  return hasher.finalize().toString();
};

// 直接拉起系统文件选择器（不渲染任何弹窗/中转 UI）。
// 微信式交互：点「图片/相册」即弹系统相册；用户取消时 resolve([])。
export interface PickFileOptions {
  accept?: string;    // 例如 'image/*'
  multiple?: boolean;
}

export const pickFiles = (options: PickFileOptions = {}): Promise<File[]> =>
  new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (options.accept) input.accept = options.accept;
    input.multiple = Boolean(options.multiple);
    // 脱离布局但仍参与点击，避免部分浏览器对 display:none 的文件框不触发选择器
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.opacity = '0';

    const finish = (files: File[]) => {
      input.remove();
      resolve(files);
    };

    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    // cancel 事件：用户点了取消（Chrome 113+/Safari 16.4+）。旧浏览器不支持时
    // input 会留在 DOM 中，但不会影响功能，下一次选择仍可正常触发。
    input.addEventListener('cancel', () => finish([]));

    document.body.appendChild(input);
    input.click();
  });

// 前端图片压缩：只处理大体积位图，等比缩放到最长边 maxEdge 并转 JPEG。
// GIF/动图跳过（压缩会丢帧），压缩失败时静默回退原图。
export const compressImage = async (
  file: File,
  options: { maxEdge?: number; quality?: number; minSize?: number } = {},
): Promise<File> => {
  const { maxEdge = 1920, quality = 0.85, minSize = 1024 * 1024 } = options;
  if (!/^image\/(jpeg|png|webp)$/i.test(file.type) || file.size <= minSize) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1) {
      bitmap.close?.();
      return file;
    }
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return file;
    }
    // PNG 透明区域转 JPEG 会变黑，垫白底
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality),
    );
    if (!blob || blob.size >= file.size) return file;
    const name = `${file.name.replace(/\.[^.]+$/, '')}.jpg`;
    return new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() });
  } catch {
    return file;
  }
};

// 将文件分片，返回Blob数组
export const createChunks = (file: File, chunkSize: number) => {
  // 为什么采用二进制格式：二进制格式是处理文件的唯一正确方式
  // MD5 计算需要原始二进制数据，
  // 分片上传需要精确的字节级操作，二进制分片可以实现
  // HTTP 协议本身就是基于二进制的，文件上传时，浏览器会将文件转换为二进制流
  // 性能优势：二进制处理很高效、 二进制分片只引用原始数据，不复制、而文本处理需要解码和编码
  //通用性：可以处理任何类型的文件，本质都是二进制文件
  const chunks: Blob[] = []; // Blob: Binary Large Object
  let start = 0;
  // 循环切分文件
  while (start < file.size) {
    const end = Math.min(start + chunkSize, file.size); // 计算分片结束位置
    chunks.push(file.slice(start, end)); // 截取分片
    start = end;
  }
  return chunks; // 返回所有分片
};

// 生成文件唯一ID（用于分片上传和断点续传）
export const generateFileId = (file: File) => {
  // 由文件名、大小、最后修改时间拼接，保证唯一性
  return `${file.name}_${file.size}_${file.lastModified}`;
};

// 文件大小格式化（字节转为可读字符串）
export const formatFileSize = (bytes: number) => {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

// 校验文件是否合法（类型、大小等）
export const validateFile = (file: File, config: UploadConfig) => {
  const errors: string[] = [];
  // 校验文件大小
  if (config.maxSize && file.size > config.maxSize) {
    errors.push(`文件大小超过限制 ${formatFileSize(config.maxSize)}`);
  }

  // 校验文件类型
  if (config.allowedTypes && config.allowedTypes.length > 0) {
    const isAllowed = config.allowedTypes.some(type => 
      file.type.includes(type) || file.name.toLowerCase().endsWith(`.${type}`)
    );
    if (!isAllowed) {
      errors.push(`不支持的文件类型: ${file.type}`);
    }
  }

  return errors; // 返回所有校验错误
};

// JS原生fetch HTTP请求
// export const request = async (url: string, options: RequestInit = {}) => {
//     // fetch 是原生 JS 提供的网络请求 API,支持跨域（需要后端允许）比 XMLHttpRequest 更现代、语法更简洁
//     // fetch(url, options)
//     // options：可选参数对象（如 method、headers、body 等）
//     // 常见返回值处理:
//     // response.json()：解析返回的 JSON 数据
//     // response.text()：解析返回的文本数据
//     // response.blob()：解析返回的二进制数据（如图片、文件）
//   const response = await fetch(`http://127.0.0.1:3007/api${url}`, {
//     ...options,
//     headers: {
//       ...options.headers,
//     }
//   });

//   // 错误处理
//   if (!response.ok) {
//     throw new Error(`HTTP error! status: ${response.status}`);
//   }

//   // 返回JSON结果
//   return response.json();
// };


// 使用封装了的 axios http请求，
import { post, get } from './http';
export const request = async <T = unknown>(url: string, options: RequestInit = {}) => {
    url = 'api' + url; // 添加前缀
    const method = options.method || 'GET';
    // post 
    if (method === 'POST') {
      let data;
      const headers = options.headers as Record<string, string>;
      
      if (options.body instanceof FormData) {
        // 文件上传：FormData 对象
        data = options.body;
      } else if (options.body && headers?.['Content-Type']?.includes('application/json')) {
        // 其他数据：JSON 数据
        data = JSON.parse(options.body as string);
      } else {
        // 不处理
        data = options.body;
      }
      
      return await post<T>(url, data);
    } else {
      // GET 请求
      return await get<T>(url);
    }
};

// ==================== 真实上传实现（聊天页 / FileUploader 共用） ====================

export interface UploadedFile {
  name: string;
  size: number;
  type: string;
  url: string;
  md5: string;
}

export interface UploadFileOptions {
  onProgress?: (percent: number) => void;
}

interface CheckResp {
  exists: boolean;
  url?: string;
}

interface SingleResp {
  url: string;
  md5?: string;
  size?: number;
  originalName?: string;
}

interface ResumeResp {
  uploadedChunks?: number[];
}

interface MergeResp {
  url: string;
  md5?: string;
}

// 上传统一走 http 封装：axios 自动携带 HttpOnly cookie，请求拦截器补 X-CSRF-Token。
// 旧版组件用裸 XHR 直打 /api/upload/single，没带 CSRF → 一律 403，图片从未真正发出去过。
const uploadPost = <T>(url: string, data: unknown, onUploadProgress?: (percent: number) => void) =>
  post<T>(`api${url}`, data, {
    // 上传耗时不可预估，关掉 axios 全局 10s 超时
    timeout: 0,
    onUploadProgress: (e) => {
      if (onUploadProgress && e.total) {
        onUploadProgress(Math.round((e.loaded / e.total) * 100));
      }
    },
  });

/**
 * 上传一个文件并返回可发送的 URL/md5。
 * 小文件走 /api/upload/single，大文件自动分片（带秒传与断点续传）。
 */
export const uploadFile = async (
  file: File,
  config: Partial<UploadConfig> = {},
  options: UploadFileOptions = {},
): Promise<UploadedFile> => {
  const cfg = { ...defaultConfig, ...config };
  const errors = validateFile(file, cfg);
  if (errors.length > 0) throw new Error(errors.join('，'));

  const md5 = await calculateFileMD5(file);

  // 秒传：同一份内容在对象存储里已有，直接复用 URL
  try {
    const check = await post<CheckResp>('api/upload/check', {
      fileMD5: md5,
      fileName: file.name,
      fileSize: file.size,
    });
    if (check.success && check.data?.exists && check.data.url) {
      options.onProgress?.(100);
      return { name: file.name, size: file.size, type: file.type, url: check.data.url, md5 };
    }
  } catch {
    // 秒传查询失败不阻断正常上传
  }

  // S3 分片除最后一片外最小 5MB：配置更小的 chunkSize 会触发 EntityTooSmall，统一抬到 5MB
  const chunkSize = Math.max(cfg.chunkSize, MIN_CHUNK_SIZE);
  if (file.size > chunkSize) {
    return uploadFileInChunks(file, md5, { ...cfg, chunkSize }, options);
  }

  const form = new FormData();
  form.append('file', file);
  if (cfg.allowedTypes?.length) form.append('allowedTypes', cfg.allowedTypes.join(','));

  const res = await uploadPost<SingleResp>('/upload/single', form, options.onProgress);
  if (!res.success || !res.data?.url) throw new Error(res.message || '上传失败');
  options.onProgress?.(100);
  return {
    name: res.data.originalName || file.name,
    size: res.data.size ?? file.size,
    type: file.type || 'application/octet-stream',
    url: res.data.url,
    md5: res.data.md5 || md5,
  };
};

// S3 multipart 的最小分片大小（除最后一片）
const MIN_CHUNK_SIZE = 5 * 1024 * 1024;

const uploadFileInChunks = async (
  file: File,
  md5: string,
  cfg: UploadConfig,
  options: UploadFileOptions,
): Promise<UploadedFile> => {
  const chunks = createChunks(file, Math.max(cfg.chunkSize, MIN_CHUNK_SIZE));
  // 会话键 = 内容哈希 + 分片数：分片数变化时不会复用旧 multipart 会话
  // （旧实现只按 md5 建会话，chunkSize 调整后会因残留分片数与 totalChunks 不符而永远合并失败）
  const fileId = `${md5}_${chunks.length}`;
  const fileName = `${Date.now()}-${file.name}`;

  let uploaded: number[] = [];
  try {
    const resume = await post<ResumeResp>(`api/upload/resume/${encodeURIComponent(fileId)}`);
    uploaded = resume.success ? (resume.data?.uploadedChunks ?? []) : [];
  } catch {
    // 无历史会话则从头发
  }

  let done = uploaded.length;
  if (done > 0) options.onProgress?.(Math.round((done / chunks.length) * 100));

  for (let i = 0; i < chunks.length; i++) {
    if (uploaded.includes(i)) continue;
    const form = new FormData();
    form.append('chunk', chunks[i]);
    form.append('totalChunks', String(chunks.length));
    form.append('fileName', fileName);
    await uploadPost(
      `/upload/chunk?uploadType=chunk&fileId=${encodeURIComponent(fileId)}&chunkIndex=${i}`,
      form,
    );
    done += 1;
    options.onProgress?.(Math.round((done / chunks.length) * 100));
  }

  const merge = await uploadPost<MergeResp>('/upload/merge', {
    fileId,
    fileName,
    totalChunks: chunks.length,
  });
  if (!merge.success || !merge.data?.url) throw new Error(merge.message || '合并分片失败');
  options.onProgress?.(100);
  return {
    name: file.name,
    size: file.size,
    type: file.type || 'application/octet-stream',
    url: merge.data.url,
    md5: merge.data.md5 || md5,
  };
};
import { post } from '@/utils/http';

// 图片上传（头像等小图）：服务端经 biz 中转写入 COS，返回公开访问 URL。
export const uploadImg = (formData: FormData) =>
  post<{ url: string }>('user/uploads/uploadImg', formData);


# 林间灰度图像渐进压缩与复核工具

将离线相机灰度画格编码为可渐进读取的 CWV1 文件。原始有效掩码和重点区域在所有渐进层都可读取。完整编码可无损还原观测像素。有限额度按整个封装字节计算，像素误差与系数误差并不总是同向变化，建议使用质量命令核对关心的区域。

## 运行

需要 Node.js 22 或更新版本，以及锁文件中固定的编译依赖。

    npm ci
    npm run build
    npm start

构建后使用 node dist/src/cli.js 查看帮助或运行命令。测试与离线演示分别为 npm test 和 npm run acceptance。演示从一幅本地合成图开始，比较完整恢复、有限预算、截短预览和归档重新读取。

## 图像与配置

图像 JSON 有 width、height、depth、pixels 和可选 regions。像素按行排列，有效值为 0 到位深上限，无观测为 null。每个重点区域是带 id、x、y、width、height、weight 的矩形。矩形从零开始，右侧和下侧不包含在范围内。多个区域可重叠，调度使用最高适用权重。子带支持范围的显示是保守估计。

- pack 写出归档，支持 levels、block、budget。预算至少须能保留画幅大小、区域和有效位图。没有预算时仍受 64 MiB 文件和数据段数量限制，请看返回的 lossless。
- decode 可用 packets 选择解码的前几个完整数据段。trim 把指定层另存完整可读取的文件。preview 裁剪由所选层还原的画格。
- inspect 和 spectrum 分别显示实际归档的段信息及原图子带统计。coverage 显示行列缺测区间和重点区域有效覆盖。
- quality 比较共同观测像素的误差。progress 检查递增的几个数据段边界。profiles 可用多套 levels 与 block 比较同一额度，每套配置另有 name。limits 提供 meanAbsoluteError、maxRegionError、gradientError。
- residual 给出超过阈值的局部误差区域。atlas 生成按小格计算的灰度误差图和对应的有效位图。没有共同像素的格只在掩码中标为缺测。
- import-pgm 支持 P2、P5 灰度图，可附黑白 PGM 掩码。export-pgm 保存灰度图和掩码为不同文件。灰度图里缺测用零占位，记得一起保留掩码。

## 缺测感知模式（可选）

默认仍按旧模式解释，旧档不需要迁移。打包或 spectrum、distribute 时加 `--evidence` 即启用缺测感知分析，封装头记录该开关；没有该开关的归档一律按旧模式读取。

该模式不改变数值编码，只额外沿同一套提升变换传递有效掩码，为每个系数和还原样本给出三档支持：`joint`（缺带两侧都有真实读数、可互相核对）、`one-side`（只有一侧观测支持）、`none`（该模板内没有可核读数，纯属填充）。支持只取决于掩码，与分块边界无关，因此移动 block 不会改变哪些像素能作为观察依据；同一掩码在不同 block 下得到完全相同的支持平面。

- 完整编码时所有原观测像素仍精确还原；测量得到的暗值 0 与无读数 null 始终分开，暗值带真实支持，null 永远是 `none` 并计入估值清单而不是读数。
- 预览允许保留填充估值，但 decode/preview 输出里这些位置仍是 null，并在 `estimated` 中按索引单列；它们不会被下一层变换当成新的有效读数，inspect/spectrum 的支持统计也只认真实掩码。
- inspect 按子带和局部块给出 joint/one-side/none 计数；spectrum 对原图给出同样的子带支持分布。
- quality 与 progress 在边缘梯度之外另给 `reliability`：joint、oneSide、unverifiable 三档各自的可比较边缘数和误差，层级减少、证据变弱时仍能说明哪类边缘误差可以与原图核对；区域结果另附该区域像素的支持计数。
- coverage 不依赖该开关，始终按原始有效位图统计缺测区间，可与上面的支持标注对照复核。

## 保存与批量复核

save、load、catalog、audit 通过一个本地目录管理图集，按 SHA-256 复用相同二进制数据。相同编号及说明可安全重试。不得在其他写入操作进行中运行 recover。该命令在原进程已退出且图集核对通过时清理遗留写入锁。

distribute 从图像数组读取 id、raster 及可选 weight，在共同额度下为不同画格选取已测量的数据段边界。返回的 offset 和 bytes 给出文件位置与长度。将这份输出和图像数据一起保存，之后用 extract 取出对应单幅。预算试算只评估公开返回的若干真实前缀，误差无法从无观测区域推断。

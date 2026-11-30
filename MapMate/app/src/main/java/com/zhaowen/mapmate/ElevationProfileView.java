package com.zhaowen.mapmate;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Shader;
import android.util.AttributeSet;
import android.view.View;

import java.util.ArrayList;
import java.util.List;

/**
 * 海拔剖面面积图（Topo Outdoor 的标志元素）。
 * 用记录轨迹时采样的海拔点画橙红折线 + 半透明填充 + 峰顶标记。
 */
public class ElevationProfileView extends View {

    private final Paint linePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint gridPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint labelPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

    private final List<Float> values = new ArrayList<>();

    public ElevationProfileView(Context c) { super(c); init(); }
    public ElevationProfileView(Context c, AttributeSet a) { super(c, a); init(); }
    public ElevationProfileView(Context c, AttributeSet a, int s) { super(c, a, s); init(); }

    private void init() {
        int track = Color.parseColor("#E4572E");
        linePaint.setColor(track);
        linePaint.setStyle(Paint.Style.STROKE);
        linePaint.setStrokeWidth(dp(2.5f));
        linePaint.setStrokeJoin(Paint.Join.ROUND);
        linePaint.setStrokeCap(Paint.Cap.ROUND);

        fillPaint.setColor(track);
        fillPaint.setStyle(Paint.Style.FILL);
        fillPaint.setAlpha(48);

        gridPaint.setColor(Color.parseColor("#DCD5C0"));
        gridPaint.setStyle(Paint.Style.STROKE);
        gridPaint.setStrokeWidth(dp(1));

        dotPaint.setColor(track);
        dotPaint.setStyle(Paint.Style.FILL);

        labelPaint.setColor(Color.parseColor("#6B6656"));
        labelPaint.setTextSize(dp(12));
        labelPaint.setTextAlign(Paint.Align.RIGHT);
    }

    private float dp(float v) { return v * getResources().getDisplayMetrics().density; }

    /** 设置海拔采样（米） */
    public void setValues(List<? extends Number> vals) {
        values.clear();
        if (vals != null) {
            for (Number n : vals) {
                if (n != null) values.add(n.floatValue());
            }
        }
        invalidate();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        int w = getWidth(), h = getHeight();
        if (w < 20 || h < 20) return;

        int padTop = (int) dp(20), padBottom = (int) dp(18), padRight = (int) dp(44);
        int graphH = h - padTop - padBottom;
        int graphW = w - padRight;

        // 三条水平参考线
        for (int i = 0; i < 3; i++) {
            float y = padTop + graphH * i / 2f;
            canvas.drawLine(0, y, graphW, y, gridPaint);
        }

        if (values.size() < 2) {
            labelPaint.setTextAlign(Paint.Align.CENTER);
            canvas.drawText("开始骑行后显示海拔剖面", w / 2f, h / 2f, labelPaint);
            return;
        }

        float min = Float.MAX_VALUE, max = -Float.MAX_VALUE;
        for (float v : values) { if (v < min) min = v; if (v > max) max = v; }
        if (max - min < 1f) max = min + 1f;

        // 峰顶标签
        int peakIdx = 0;
        for (int i = 1; i < values.size(); i++) if (values.get(i) > values.get(peakIdx)) peakIdx = i;

        float stepX = graphW / (float) (values.size() - 1);
        Path line = new Path(), fill = new Path();
        float peakX = 0, peakY = 0;

        for (int i = 0; i < values.size(); i++) {
            float x = i * stepX;
            float y = padTop + graphH * (1 - (values.get(i) - min) / (max - min));
            if (i == 0) { line.moveTo(x, y); fill.moveTo(x, h - padBottom); fill.lineTo(x, y); }
            else { line.lineTo(x, y); fill.lineTo(x, y); }
            if (i == peakIdx) { peakX = x; peakY = y; }
        }
        fill.lineTo(graphW, h - padBottom);
        fill.close();

        // 渐变填充：上橙下半透明
        fillPaint.setShader(new LinearGradient(0, padTop, 0, h - padBottom,
                Color.parseColor("#E4572E"), Color.parseColor("#F6D9C8"), Shader.TileMode.CLAMP));
        canvas.drawPath(fill, fillPaint);
        canvas.drawPath(line, linePaint);

        // 峰顶圆点 + 数值
        canvas.drawCircle(peakX, peakY, dp(4), dotPaint);
        labelPaint.setTextAlign(Paint.Align.RIGHT);
        canvas.drawText(String.valueOf(Math.round(values.get(peakIdx))), w - dp(2), padTop + dp(4), labelPaint);

        // 纵轴刻度
        labelPaint.setTextAlign(Paint.Align.RIGHT);
        canvas.drawText(String.valueOf(Math.round(max)), graphW - dp(6), padTop + dp(12), labelPaint);
        canvas.drawText(String.valueOf(Math.round(min)), graphW - dp(6), h - padBottom - dp(4), labelPaint);
    }
}

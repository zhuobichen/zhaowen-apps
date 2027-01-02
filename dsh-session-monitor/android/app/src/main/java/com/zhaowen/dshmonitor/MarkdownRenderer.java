package com.zhaowen.dshmonitor;

import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextPaint;
import android.text.style.BackgroundColorSpan;
import android.text.style.ClickableSpan;
import android.text.style.ForegroundColorSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StrikethroughSpan;
import android.text.style.StyleSpan;
import android.text.style.TypefaceSpan;
import android.view.View;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 轻量 Markdown → Spannable：支持标题、加粗/斜体/删除线、行内代码、代码块、围栏、列表、引用、
 * 链接、表格（按等宽块显示）与分隔线。只在手机本地渲染，不联网取图。
 */
public class MarkdownRenderer {

    public interface LinkHandler {
        void onLink(String url);
    }

    private static class Seg {
        String text;
        boolean bold;
        boolean italic;
        boolean strike;
        boolean code;
        boolean monoBlock;
        boolean quote;
        String url;
        float scale = 1f;
    }

    private static final Pattern HEADING = Pattern.compile("^(#{1,6})\\s+(.*)$");
    private static final Pattern HR = Pattern.compile("^\\s*([-*_])\\s*(\\1\\s*){2,}$");
    private static final Pattern BULLET = Pattern.compile("^(\\s*)[-*+]\\s+(.*)$");
    private static final Pattern NUMBERED = Pattern.compile("^(\\s*)(\\d+)[.)]\\s+(.*)$");

    public static CharSequence render(Context ctx, String markdown) {
        return render(ctx, markdown, null);
    }

    public static CharSequence render(Context ctx, String markdown, LinkHandler linkHandler) {
        int ink = ctx.getColor(R.color.ink);
        int ink2 = ctx.getColor(R.color.ink2);
        int ink3 = ctx.getColor(R.color.ink3);
        int accent = ctx.getColor(R.color.teal);
        int codeBg = ctx.getColor(R.color.surface2);
        if (markdown == null) markdown = "";
        String text = markdown.replace("\r\n", "\n").replace('\r', '\n');
        String[] lines = text.split("\n", -1);
        List<Seg> out = new ArrayList<>();
        int i = 0;
        while (i < lines.length) {
            String raw = lines[i];
            String line = raw;
            String trimmed = line.trim();

            // 围栏代码块
            if (trimmed.startsWith("```")) {
                StringBuilder code = new StringBuilder();
                i++;
                while (i < lines.length && !lines[i].trim().startsWith("```")) {
                    code.append(lines[i]).append('\n');
                    i++;
                }
                if (i < lines.length) i++;
                Seg seg = new Seg();
                seg.text = code.toString();
                seg.monoBlock = true;
                seg.code = true;
                out.add(seg);
                Seg gap = new Seg();
                gap.text = "\n";
                out.add(gap);
                continue;
            }

            // Markdown 表格：整段按等宽文本块显示，保住列对齐
            if (trimmed.startsWith("|") && trimmed.contains("|")) {
                StringBuilder table = new StringBuilder();
                int start = i;
                while (i < lines.length && lines[i].trim().startsWith("|")) {
                    String row = lines[i].trim();
                    if (!row.matches("^[|\\s:.-]+$")) table.append(row).append('\n');
                    i++;
                }
                if (i > start) {
                    Seg seg = new Seg();
                    seg.text = table.toString();
                    seg.monoBlock = true;
                    seg.code = true;
                    out.add(seg);
                    Seg gap = new Seg();
                    gap.text = "\n";
                    out.add(gap);
                    continue;
                }
            }

            if (trimmed.isEmpty()) {
                // 合并连续空行
                if (!out.isEmpty()) {
                    Seg last = out.get(out.size() - 1);
                    if (!"\n\n".equals(last.text)) {
                        Seg gap = new Seg();
                        gap.text = "\n";
                        out.add(gap);
                    }
                }
                i++;
                continue;
            }

            Matcher h = HEADING.matcher(trimmed);
            if (h.matches()) {
                int level = h.group(1).length();
                float scale = level == 1 ? 1.34f : level == 2 ? 1.24f : level == 3 ? 1.15f : 1.07f;
                List<Seg> inner = parseInline(h.group(2));
                for (Seg s : inner) {
                    s.bold = true;
                    s.scale = Math.max(s.scale, scale);
                    out.add(s);
                }
                out.add(gap());
                i++;
                continue;
            }

            if (HR.matcher(trimmed).matches()) {
                Seg hr = new Seg();
                hr.text = "──────────────";
                hr.quote = true;
                out.add(hr);
                out.add(gap());
                i++;
                continue;
            }

            if (trimmed.startsWith(">")) {
                String content = trimmed.substring(1);
                if (content.startsWith(" ")) content = content.substring(1);
                List<Seg> inner = parseInline(content);
                for (Seg s : inner) {
                    s.quote = true;
                    s.italic = true;
                    out.add(s);
                }
                out.add(gap());
                i++;
                continue;
            }

            Matcher b = BULLET.matcher(line);
            if (b.matches()) {
                int indent = b.group(1).length();
                Seg bullet = new Seg();
                bullet.text = spaces(indent) + "• ";
                out.add(bullet);
                out.addAll(parseInline(b.group(2)));
                out.add(gap());
                i++;
                continue;
            }

            Matcher n = NUMBERED.matcher(line);
            if (n.matches()) {
                Seg num = new Seg();
                num.text = spaces(n.group(1).length()) + n.group(2) + ". ";
                out.add(num);
                out.addAll(parseInline(n.group(3)));
                out.add(gap());
                i++;
                continue;
            }

            out.addAll(parseInline(line));
            out.add(gap());
            i++;
        }

        SpannableStringBuilder sb = new SpannableStringBuilder();
        for (Seg seg : out) {
            if (seg.text == null || seg.text.isEmpty()) continue;
            int start = sb.length();
            sb.append(seg.text);
            int end = sb.length();
            if (seg.monoBlock) {
                sb.setSpan(new TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                sb.setSpan(new RelativeSizeSpan(14f / 16f), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                sb.setSpan(new BackgroundColorSpan(codeBg), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                sb.setSpan(new ForegroundColorSpan(ink), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                continue;
            }
            if (seg.code) {
                sb.setSpan(new TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                sb.setSpan(new RelativeSizeSpan(14f / 16f), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                sb.setSpan(new BackgroundColorSpan(codeBg), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            if (seg.bold) sb.setSpan(new StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (seg.italic) sb.setSpan(new StyleSpan(Typeface.ITALIC), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (seg.strike) sb.setSpan(new StrikethroughSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (seg.scale != 1f) sb.setSpan(new RelativeSizeSpan(seg.scale), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (seg.quote) {
                sb.setSpan(new ForegroundColorSpan(ink2), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (!seg.code) {
                sb.setSpan(new ForegroundColorSpan(seg.url != null ? accent : ink), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            if (seg.url != null && !seg.url.isEmpty()) {
                final String url = seg.url;
                sb.setSpan(new ClickableSpan() {
                    @Override public void onClick(View widget) {
                        if (linkHandler != null) {
                            linkHandler.onLink(url);
                            return;
                        }
                        try {
                            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            widget.getContext().startActivity(intent);
                        } catch (Exception ignored) {
                            /* 不是可打开链接 */
                        }
                    }

                    @Override public void updateDrawState(TextPaint ds) {
                        ds.setColor(accent);
                        ds.setUnderlineText(true);
                    }
                }, start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
        }
        // 去掉末尾多余空行
        while (sb.length() > 0 && (sb.charAt(sb.length() - 1) == '\n')) sb.delete(sb.length() - 1, sb.length());
        return sb;
    }

    private static Seg gap() {
        Seg s = new Seg();
        s.text = "\n";
        return s;
    }

    private static String spaces(int n) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < Math.min(8, n); i++) sb.append(' ');
        return sb.toString();
    }

    /** 简单行内解析：`code`、**粗体**、*斜体*、~~删除线~~、[文字](链接)、![图](链接) */
    private static List<Seg> parseInline(String text) {
        List<Seg> segs = new ArrayList<>();
        StringBuilder plain = new StringBuilder();
        int i = 0;
        int n = text.length();
        while (i < n) {
            char c = text.charAt(i);
            if (c == '\\' && i + 1 < n) {
                plain.append(text.charAt(i + 1));
                i += 2;
                continue;
            }
            if (c == '`') {
                int end = text.indexOf('`', i + 1);
                if (end > i + 1) {
                    flushPlain(segs, plain);
                    Seg s = new Seg();
                    s.text = text.substring(i + 1, end);
                    s.code = true;
                    segs.add(s);
                    i = end + 1;
                    continue;
                }
            }
            if ((c == '*' || c == '_') && i + 1 < n && text.charAt(i + 1) == c) {
                String marker = text.substring(i, i + 2);
                int end = text.indexOf(marker, i + 2);
                if (end > i + 2) {
                    flushPlain(segs, plain);
                    List<Seg> inner = parseInline(text.substring(i + 2, end));
                    for (Seg s : inner) s.bold = true;
                    segs.addAll(inner);
                    i = end + 2;
                    continue;
                }
            }
            if (c == '~' && i + 1 < n && text.charAt(i + 1) == '~') {
                int end = text.indexOf("~~", i + 2);
                if (end > i + 2) {
                    flushPlain(segs, plain);
                    List<Seg> inner = parseInline(text.substring(i + 2, end));
                    for (Seg s : inner) s.strike = true;
                    segs.addAll(inner);
                    i = end + 2;
                    continue;
                }
            }
            if (c == '*' || (c == '_' && isEmphasisBoundary(text, i))) {
                if (i + 1 < n && text.charAt(i + 1) != ' ' && text.charAt(i + 1) != c) {
                    int end = findEmphasisEnd(text, i + 1, c);
                    if (end > i + 1) {
                        flushPlain(segs, plain);
                        List<Seg> inner = parseInline(text.substring(i + 1, end));
                        for (Seg s : inner) s.italic = true;
                        segs.addAll(inner);
                        i = end + 1;
                        continue;
                    }
                }
            }
            if ((c == '[' || (c == '!' && i + 1 < n && text.charAt(i + 1) == '['))) {
                boolean image = c == '!';
                int open = image ? i + 1 : i;
                int closeLabel = text.indexOf(']', open + 1);
                if (closeLabel > open && closeLabel + 1 < n && text.charAt(closeLabel + 1) == '(') {
                    int closeUrl = text.indexOf(')', closeLabel + 2);
                    if (closeUrl > closeLabel + 1) {
                        flushPlain(segs, plain);
                        String label = text.substring(open + 1, closeLabel);
                        String url = text.substring(closeLabel + 2, closeUrl).trim();
                        if (image && (label.isEmpty())) label = "图片";
                        List<Seg> inner = parseInline(label);
                        for (Seg s : inner) s.url = url;
                        segs.addAll(inner);
                        i = closeUrl + 1;
                        continue;
                    }
                }
            }
            plain.append(c);
            i++;
        }
        flushPlain(segs, plain);
        return segs;
    }

    private static boolean isEmphasisBoundary(String text, int i) {
        if (i == 0) return true;
        char prev = text.charAt(i - 1);
        return !Character.isLetterOrDigit(prev);
    }

    private static int findEmphasisEnd(String text, int from, char marker) {
        for (int j = from; j < text.length(); j++) {
            if (text.charAt(j) != marker) continue;
            if (marker == '_') {
                boolean beforeWord = j > 0 && Character.isLetterOrDigit(text.charAt(j - 1));
                boolean afterWord = j + 1 < text.length() && Character.isLetterOrDigit(text.charAt(j + 1));
                if (beforeWord && afterWord) continue;
            }
            if (j > from && text.charAt(j - 1) != ' ') return j;
        }
        return -1;
    }

    private static void flushPlain(List<Seg> segs, StringBuilder plain) {
        if (plain.length() == 0) return;
        Seg s = new Seg();
        s.text = plain.toString();
        segs.add(s);
        plain.setLength(0);
    }
}

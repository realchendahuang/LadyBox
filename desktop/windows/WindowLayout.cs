using System.Drawing;

namespace Cage.Windows;

internal sealed record WindowPlacement(int X, int Y, int Width, int Height, int Dpi, bool Maximized);

internal static class WindowLayout
{
    public static Size Minimum(Rectangle work, int dpi) => new(
        Math.Min(work.Width, (int)Math.Round(900 * dpi / 96.0)),
        Math.Min(work.Height, (int)Math.Round(560 * dpi / 96.0)));

    public static Rectangle Bounds(Rectangle work, int dpi, WindowPlacement? saved)
    {
        var minimum = Minimum(work, dpi);
        int width, height, x, y;
        if (saved is { Width: > 0, Height: > 0, Dpi: > 0 })
        {
            width = (int)Math.Round(saved.Width * dpi / (double)saved.Dpi);
            height = (int)Math.Round(saved.Height * dpi / (double)saved.Dpi);
            x = saved.X; y = saved.Y;
        }
        else
        {
            var dpiScale = dpi / 96.0;
            width = Math.Min((int)Math.Round(1200 * dpiScale), (int)Math.Round(work.Width * 0.90));
            height = Math.Min((int)Math.Round(780 * dpiScale), (int)Math.Round(work.Height * 0.90));
            x = work.Left + (work.Width - width) / 2;
            y = work.Top + (work.Height - height) / 2;
        }
        width = Math.Clamp(width, minimum.Width, work.Width);
        height = Math.Clamp(height, minimum.Height, work.Height);
        return new Rectangle(Math.Clamp(x, work.Left, work.Right - width),
            Math.Clamp(y, work.Top, work.Bottom - height), width, height);
    }
}

// A window with what the apps that come with Windows no longer have: a classic menu bar, and a
// message box. desktop-test.mjs builds and opens it. Its title says when Windows is in the menu,
// so that this is known without asking the helper.
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

static class TestWindow {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  // Arguments: the window's title, and the title of a message box to open at once, if any.
  [STAThread]
  static void Main(string[] args) {
    SetProcessDPIAware();
    string title = args[0];
    var form = new Form { Text = title, Size = new Size(700, 400) };
    form.Menu = new MainMenu(new[] {
      new MenuItem("&File", new[] { new MenuItem("&Open..."), new MenuItem("E&xit") }),
      new MenuItem("&Help", new[] { new MenuItem("&About") }),
    });
    form.MenuStart += delegate { form.Text = title + " in menu"; };
    form.MenuComplete += delegate { form.Text = title; };
    form.Controls.Add(new Button { Text = "&Check", Location = new Point(40, 40), AutoSize = true });
    form.Controls.Add(new Button { Text = "Plain", Location = new Point(200, 40), AutoSize = true });
    if (args.Length > 1) {
      form.Shown += delegate {
        MessageBox.Show(form, "An ordinary question.", args[1], MessageBoxButtons.YesNoCancel);
      };
    }
    Application.Run(form);
  }
}

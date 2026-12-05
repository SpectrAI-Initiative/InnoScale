import javax.tools.ToolProvider;

public class Compile {
    public static void main(String[] args) {
        System.exit(ToolProvider.getSystemJavaCompiler().run(null, null, null, args));
    }
}

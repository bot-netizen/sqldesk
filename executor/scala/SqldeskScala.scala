// One notebook's Scala interpreter, holding a Spark Connect session.
//
// Spark's own `spark-shell --remote` is an Ammonite REPL that insists on a
// terminal: piped, it fails opening /dev/tty. So the executor runs this
// instead -- the Scala compiler's interpreter, driven over stdin and stdout
// with a protocol a program can read:
//
//   in:  one line per cell, the code base64-encoded (UTF-8)
//   out: "<<SQLDESK-READY>>" once, then per cell
//        "<<SQLDESK-DONE>> <ok|error|incomplete> <output, base64>"
//
// Nothing else is written to stdout. What a cell prints, the values it binds
// as the REPL echoes them, and its errors all go into that cell's output;
// Spark's own logging goes to stderr.
//
// SIGINT cancels what the session is running on the cluster
// (`interruptAll`), and the cell fails with Spark's cancellation -- the
// interpreter and its values stay, which is what stop means in a notebook.
//
// Built against the Scala and Spark Connect client jars of the image it runs
// in (see Dockerfile.executor-scala), so it is always the cluster's version.

import java.io.{BufferedReader, InputStreamReader, OutputStream, PrintStream, PrintWriter}
import java.nio.charset.StandardCharsets.UTF_8
import java.util.Base64

import scala.tools.nsc.Settings
import scala.tools.nsc.interpreter.{IMain, Results}
import scala.tools.nsc.interpreter.shell.ReplReporterImpl

object SqldeskScala {
  private val Ready = "<<SQLDESK-READY>>"
  private val Done = "<<SQLDESK-DONE>>"

  /** Where interpreter output goes: the current cell's buffer, else stderr. */
  private final class Switch(fallback: OutputStream) extends OutputStream {
    @volatile var target: OutputStream = fallback
    override def write(b: Int): Unit = target.write(b)
    override def write(b: Array[Byte], off: Int, len: Int): Unit = target.write(b, off, len)
    override def flush(): Unit = target.flush()
  }

  def main(args: Array[String]): Unit = {
    val remote = sys.env.getOrElse("SPARK_REMOTE", "")
    if (remote.isEmpty) {
      System.err.println("SPARK_REMOTE is not set: this interpreter has no cluster to reach.")
      sys.exit(2)
    }
    val protocol = new PrintStream(new java.io.FileOutputStream(java.io.FileDescriptor.out), true, "UTF-8")
    val switch = new Switch(System.err)
    val captured = new PrintStream(switch, true, "UTF-8")
    // Anything that writes to System.out directly -- a library, a cell -- lands
    // in the cell's output and never in the protocol.
    System.setOut(captured)

    val settings = new Settings()
    settings.usejavacp.value = true
    // Compiled cells as class files on disk, so the cluster can be sent them:
    // a lambda in `map` or a `udf` runs over there, and needs its class.
    val classes = java.nio.file.Files.createTempDirectory("sqldesk-scala-classes")
    settings.Yreploutdir.value = classes.toString
    val reporter = new ReplReporterImpl(settings, new PrintWriter(captured, true))
    val intp = new IMain(settings, reporter)

    // The Connect builder by name: with the classic jars on the classpath too,
    // the generic one would start a local Spark in this process instead.
    val connect = org.apache.spark.sql.connect.SparkSession.builder().remote(remote).getOrCreate()
    connect.registerClassFinder(new org.apache.spark.sql.connect.client.REPLClassDirMonitor(classes.toString))
    val spark: org.apache.spark.sql.SparkSession = connect
    sun.misc.Signal.handle(
      new sun.misc.Signal("INT"),
      _ => {
        try spark.interruptAll()
        catch { case e: Throwable => System.err.println("could not interrupt: " + e) }
      }
    )

    def run(code: String): (String, String) = {
      val buffer = new java.io.ByteArrayOutputStream()
      switch.target = buffer
      val result =
        try Console.withOut(captured) { Console.withErr(captured) { intp.interpret(code) } }
        catch {
          case e: Throwable =>
            captured.println(e.toString)
            Results.Error
        } finally {
          captured.flush()
          switch.target = System.err
        }
      val status = result match {
        case Results.Success    => "ok"
        case Results.Incomplete => "incomplete"
        case _                  => "error"
      }
      (status, new String(buffer.toByteArray, UTF_8))
    }

    // Quietly: the bindings and imports every cell can assume.
    reporter.withoutPrintingResults {
      intp.bind("spark", "org.apache.spark.sql.SparkSession", spark)
      run(
        "import org.apache.spark.sql._\nimport org.apache.spark.sql.functions._\n" +
          "import org.apache.spark.sql.types._\nimport spark.implicits._"
      )
    }
    // The connection is made here, so a wrong address fails the session at
    // start -- where it can say so -- rather than on somebody's first cell.
    val (checked, said) = run("spark.version")
    if (checked != "ok") {
      System.err.println("Could not reach Spark Connect at " + remote + ": " + said)
      sys.exit(3)
    }
    protocol.println(Ready)

    val input = new BufferedReader(new InputStreamReader(System.in, UTF_8))
    var line = input.readLine()
    while (line != null) {
      val code =
        try new String(Base64.getDecoder.decode(line.trim), UTF_8)
        catch { case _: IllegalArgumentException => null }
      val (status, output) =
        if (code == null) ("error", "The executor sent a cell this interpreter could not read.")
        else run(code)
      protocol.println(Done + " " + status + " " + Base64.getEncoder.encodeToString(output.getBytes(UTF_8)))
      line = input.readLine()
    }
    try spark.stop()
    catch { case _: Throwable => () }
  }
}
